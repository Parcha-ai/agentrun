// The server's gauge: a `server_gauge` line every SERVER_GAUGE_EVERY_MS with how long its event loop was held over the
// interval (the delay's median, 99th percentile and longest past the monitor's own sampling interval, in whole ms, from
// node's own monitor: 0 on an idle loop), its heap and resident
// memory (MiB), and the work under way (loop-doing.ts). A loop held for seconds holds every request and every store
// transaction open across it, which Postgres ends as idle; the gauge shows that pressure before a stall, and the stall's own
// line (server.ts, server_loop_stall) names the work that held it.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { logLine } from "./print.js";

/** How often the gauge line is said (ms). */
export const SERVER_GAUGE_EVERY_MS = 60_000;
/** How finely the loop's delay is sampled (ms). */
const LOOP_DELAY_RESOLUTION_MS = 20;
const MIB = 1024 * 1024;

/** A delay the monitor recorded (`ns`), in ms past its own sampling interval: each sample it records is that whole interval
 *  (LOOP_DELAY_RESOLUTION_MS) and the delay past it, so the interval is taken off, never below 0. 0 when not a number. */
export const loopDelayMs = (ns: number): number => (Number.isFinite(ns) ? Math.max(0, ns / 1e6 - LOOP_DELAY_RESOLUTION_MS) : 0);

/** The loop's delay over an interval (ms) and the process's memory (bytes) a gauge line says. */
export interface ServerGauge {
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly heapUsedBytes: number;
  readonly heapTotalBytes: number;
  readonly rssBytes: number;
  readonly inFlight: number;
}

/** The gauge line. */
export const serverGaugeLine = (gauge: ServerGauge): string =>
  logLine("server_gauge", {
    loop_p50_ms: Math.round(gauge.p50Ms),
    loop_p99_ms: Math.round(gauge.p99Ms),
    loop_max_ms: Math.round(gauge.maxMs),
    heap_used_mib: Math.round(gauge.heapUsedBytes / MIB),
    heap_total_mib: Math.round(gauge.heapTotalBytes / MIB),
    rss_mib: Math.round(gauge.rssBytes / MIB),
    in_flight: gauge.inFlight,
  });

/** Says the gauge line through `write` every `everyMs` (its timer never holds the process up) until stop(). `inFlight`: the
 *  work under way (loop-doing.ts). The monitor's histogram counts in ns and is reset at each line; with no sample yet, its
 *  figures are 0. The figures said are the delay alone (loopDelayMs). */
export function startServerGauge({ write, inFlight, everyMs = SERVER_GAUGE_EVERY_MS }: { write: (line: string) => void; inFlight: () => number; everyMs?: number }): { stop(): void } {
  const monitor = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  monitor.enable();
  const ms = loopDelayMs;
  const timer = setInterval(() => {
    try {
      const memory = process.memoryUsage();
      const sampled = monitor.count > 0;
      write(serverGaugeLine({
        p50Ms: sampled ? ms(monitor.percentile(50)) : 0,
        p99Ms: sampled ? ms(monitor.percentile(99)) : 0,
        maxMs: sampled ? ms(monitor.max) : 0,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        rssBytes: memory.rss,
        inFlight: inFlight(),
      }));
    } catch {
      // A gauge it could not read or write never stops the server.
    }
    monitor.reset();
  }, everyMs);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      monitor.disable();
    },
  };
}
