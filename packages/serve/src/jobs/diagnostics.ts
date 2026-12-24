import { startHeapWatch } from "../heap-watch.js";
import { shipLine } from "../line-out.js";
import type { LoopWatch } from "../liveness.js";
import type { LoadShed } from "../load-shed.js";
import { loopDoing } from "../loop-doing.js";
import { logLine } from "../print.js";
import { startServerGauge } from "../server-gauge.js";
import { STALL_PROFILE_ENV, startStallProfile } from "../stall-profile.js";

type Log = ((line: string) => void) | undefined;

export function watchStalls(loopWatch: LoopWatch, log: Log) {
  // A hold of the loop past its stall bound is said once it is over, with the work that overlapped it, background builds
  // first and then requests, newest first (loop-doing.ts): a listing's build, a webhook's notice, a request. One of them
  // held the loop.
  loopWatch.onStall((heldMs) => {
    const doing = loopDoing.during(heldMs).map((work) => `${work.label} ${work.ms}ms`).join(", ");
    const line = logLine("server_loop_stall", { held_ms: Math.round(heldMs), doing: doing || "none", level: "warn" });
    log ? log(line) : void process.stderr.write(`agentrun-serve: ${line}\n`);
  });
}

/** The most characters of the work under way a stall profile's line names: the snapshot it travels in is bounded. */
const DOING_MAX = 400;

/** The work under way now: each request's method and route template, each build's label, and ms. Never a path or a value. */
const doingNow = (): { doing: string } => ({ doing: loopDoing.underWay().map((work) => `${work.label} ${work.ms}ms`).join(", ").slice(0, DOING_MAX) || "none" });

/** Register each stop as soon as its watch starts so a failed start can unwind them independently. */
export function startDiagnostics({ log, quiet, shed, options, stops }: {
  log: Log;
  quiet: boolean;
  shed: LoadShed | undefined;
  options: { gaugeEveryMs?: number; logFd?: number };
  stops: Array<() => Promise<void>>;
}) {
  // Its gauge (server-gauge.ts): the loop's delay, its memory and the work under way, every minute, where it logs.
  const gauge = log && !quiet ? startServerGauge({ write: log, inFlight: () => loopDoing.inFlight(), ...(shed ? { shed: () => ({ reads: shed.inFlight(), refused: shed.refused() }) } : {}), ...(options.gaugeEveryMs === undefined ? {} : { everyMs: options.gaugeEveryMs }) }) : undefined;
  stops.unshift(async () => gauge?.stop());
  // Its heap watch (heap-watch.ts): a line naming the work under way while the heap climbs toward its limit, every second.
  const heapWatch = log && !quiet ? startHeapWatch({ write: log }) : undefined;
  const stopHeapWatch = async () => heapWatch?.stop();
  stops.unshift(stopHeapWatch);
  // Its stall profile (stall-profile.ts): a line naming the code that held the loop, taken from a worker while it is held,
  // with the work under way before the hold. A hold still under way when its profile ends is said by the worker itself,
  // straight to the log's fd (logFd): one that never ends would otherwise leave no line at all.
  const stallProfile = log && !quiet && process.env[STALL_PROFILE_ENV]?.trim() !== "0" ? startStallProfile({ write: log, snapshot: doingNow, ...(options.logFd === undefined ? {} : { heldFd: options.logFd, shipped: (line: string) => shipLine(line, "warn") }) }) : undefined;
  const stopStallProfile = async () => stallProfile?.stop();
  stops.unshift(stopStallProfile);

  return {
    stopGauge() {
      gauge?.stop();
    },
    async stopWatches() {
      await stopHeapWatch();
      await stopStallProfile();
    },
  };
}
