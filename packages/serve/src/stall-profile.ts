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
// A hold that outlasts the profile is said by the worker itself (`heldFd`): the held thread can't write
// the line, and a supervisor that kills a process whose loop stands still (its heartbeat stale) would kill it before the
// hold ended and the line was said. The worker writes it to `heldFd` at once, with the hold's length so far and the last
// snapshot taken before it (the steps a runner's runs had open, a server's work under way), and the thread, once its loop comes back, writes it to no
// stream again: it only hands that same line to the log exporter (`shipped`), which a held thread can't reach either. A profile the held thread never answers (a long native call, a read of a mount that hangs: V8 starts its
// profiler only between two steps of JavaScript) is said as `profile=unanswered` once STALL_UNANSWERED_MS has passed.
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
/** How long past its end a profile the held thread has not answered is said as unanswered (ms). */
export const STALL_UNANSWERED_MS = 5_000;
/** The most characters of a line the worker writes itself, and of each function path in it. */
export const HELD_LINE_MAX = 2_048;
export const HELD_PATH_MAX = 400;
/** The most bytes of the last snapshot the worker reads (open-steps.ts heldSnapshot: a few steps and four numbers). */
const SNAPSHOT_BYTES = 1_024;
/** How often this thread counts up (ms). */
const BEAT_MS = 100;
/** How long a stop waits for the worker's end (ms): one inside a write that does not come back (a disk that stalls) ends
 *  only with it, and the close goes on without it. */
const STOP_MS = 1_000;
/** How many functions a line names, and how many callers of each. */
const NAMED = 3;
const CALLERS = 4;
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
  /** Where the worker writes the line of a hold still under way when its profile ends (`heldFd`): none, it never does. */
  readonly heldFd?: number;
  /** The line's event and its own fields, for the line the worker writes. */
  readonly event: string;
  readonly fields: Readonly<Record<string, string>>;
  /** The last snapshot this thread took, as JSON: its length in bytes at [0], then its bytes (snapshotOf reads it). */
  readonly snapshot?: SharedArrayBuffer;
}

/** The last snapshot kept in `shared` (startStallProfile's), each field named `before_`; none when none was kept. */
export function snapshotOf(shared: SharedArrayBuffer | undefined): Record<string, string | number> {
  if (!shared) return {};
  const length = Atomics.load(new Int32Array(shared, 0, 1), 0);
  if (length <= 0 || length > SNAPSHOT_BYTES) return {};
  try {
    const read = JSON.parse(new TextDecoder().decode(new Uint8Array(shared, 4, length).slice())) as Record<string, string | number>;
    return prefixed("before", read);
  } catch {
    return {};
  }
}

/** The line the worker writes of a hold still under way: `own` (stallProfileFields, or `profile=unanswered`) with the
 *  hold's length so far and the last snapshot before it, each path cut to HELD_PATH_MAX and the line to HELD_LINE_MAX.
 *  Function names, files, lines, counts and ms alone: never a value. */
export function heldLine(watch: Pick<StallProfileWatch, "event" | "fields" | "snapshot">, own: Record<string, string | number>, heldMs: number): string {
  const cut = Object.fromEntries(Object.entries(own).map(([name, value]) => [name, typeof value === "string" && value.length > HELD_PATH_MAX ? `${value.slice(0, HELD_PATH_MAX - 1)}…` : value]));
  const line = logLine(watch.event, { ...watch.fields, ...cut, still_held: 1, held_ms: Math.round(heldMs), ...snapshotOf(watch.snapshot), level: "warn" });
  return bytesAtMost(line, HELD_LINE_MAX);
}

/** `line` when its UTF-8 is at most `max` bytes, else its head cut at a character with "… level=warn" after it, `max`
 *  bytes at most: a function, file or runner name need not be ASCII. */
export function bytesAtMost(line: string, max: number): string {
  if (Buffer.byteLength(line) <= max) return line;
  const end = "… level=warn";
  let head = [...line];
  const room = max - Buffer.byteLength(end);
  let bytes = Buffer.byteLength(line);
  while (bytes > room && head.length) bytes -= Buffer.byteLength(head.pop()!);
  return `${head.join("")}${end}`;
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
 *  (a runner's: open-steps.ts heldSnapshot; a server's: the work under way, jobs/diagnostics.ts) is taken on this thread at each beat, and a line carries the hold's length
 *  and two of them: the last one before the hold (`before_`) and the first after it (`after_`), of the latest hold
 *  before the line. A snapshot can't be taken while the loop is held, nor by the worker, which sees none of this
 *  thread's state. `workerUrl` is a test's to set. */
export function startStallProfile({ write, afterMs = STALL_PROFILE_AFTER_MS, forMs = STALL_PROFILE_FOR_MS, everyMs = STALL_PROFILE_EVERY_MS, workerUrl = serveFile("dist/stall-profile-worker.js"), event = SERVER_STALL_PROFILE, fields = {}, snapshot, heldFd, shipped }: { write: (line: string) => void; afterMs?: number; forMs?: number; everyMs?: number; workerUrl?: URL; event?: string; fields?: Readonly<Record<string, string>>; snapshot?: () => Record<string, string | number>; heldFd?: number; shipped?: (line: string) => void }): { stop: () => Promise<void> } {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  // The last snapshot, kept where the worker reads it: the held thread can't hand it over.
  const shared = snapshot && heldFd !== undefined ? new SharedArrayBuffer(4 + SNAPSHOT_BYTES) : undefined;
  const keep = (taken: Record<string, string | number>): void => {
    if (!shared) return;
    const bytes = new TextEncoder().encode(JSON.stringify(taken));
    if (bytes.length > SNAPSHOT_BYTES) return;
    Atomics.store(new Int32Array(shared, 0, 1), 0, 0);
    new Uint8Array(shared, 4, bytes.length).set(bytes);
    Atomics.store(new Int32Array(shared, 0, 1), 0, bytes.length);
  };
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
    keep(after);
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
    worker = new Worker(workerUrl, { execArgv: [], env: {}, workerData: { beat, afterMs, forMs, everyMs, event, fields: { ...fields }, ...(heldFd === undefined ? {} : { heldFd }), ...(shared ? { snapshot: shared } : {}) } satisfies StallProfileWatch, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    worker.on("message", (own: Record<string, string | number>) => {
      look();
      // A line the worker wrote itself while the loop was held: handed to the exporter alone, never written again.
      if (typeof own.written === "string") {
        try {
          shipped?.(own.written);
        } catch {
          // The exporter's.
        }
        held = undefined;
        return;
      }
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
      if (!worker) return;
      let bound: NodeJS.Timeout | undefined;
      await Promise.race([worker.terminate(), new Promise((resolve) => (bound = setTimeout(resolve, STOP_MS)))]);
      clearTimeout(bound);
    },
  };
}
