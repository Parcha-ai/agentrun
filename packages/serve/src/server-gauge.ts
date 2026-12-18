// The server's gauge: a `server_gauge` line every SERVER_GAUGE_EVERY_MS with how long its event loop was held over the
// interval (the delay's median, 99th percentile and longest past the monitor's own sampling interval, in whole ms, from
// node's own monitor: 0 on an idle loop), its heap and resident
// memory (MiB), the work under way (loop-doing.ts), and the read-aheads that went wrong over the interval (read-ahead.ts
// readAheadFallbacks: read_ahead_missed, a read its list did not make, so the view was built again holding a transaction
// open while it renders; read_ahead_failed, a read-ahead the store failed, tried once more), and with load shedding on
// (load-shed.ts) the reads in flight (reads_in_flight) and the reads refused over the interval, by why (shed_loop_behind,
// shed_server_busy, shed_caller_busy). A loop held for seconds holds every request and every store
// transaction open across it, which Postgres ends as idle; the gauge shows that pressure before a stall, and the stall's own
// line (server.ts, server_loop_stall) names the work that held it.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { logLine } from "./print.js";
import type { ShedReason } from "./load-shed.js";
import { type ReadAheadFallback, readAheadFallbacks } from "./read-ahead.js";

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
  /** Builds made again inside a snapshot over the interval, by why. */
  readonly readAhead: Readonly<Record<ReadAheadFallback, number>>;
  /** With load shedding on: the reads in flight now, and those refused over the interval, by why. */
  readonly shed?: { readonly reads: number; readonly refused: Readonly<Record<ShedReason, number>> };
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
    read_ahead_missed: gauge.readAhead.missed,
    read_ahead_failed: gauge.readAhead.failed,
    ...(gauge.shed ? { reads_in_flight: gauge.shed.reads, shed_loop_behind: gauge.shed.refused.loop_behind, shed_server_busy: gauge.shed.refused.server_busy, shed_caller_busy: gauge.shed.refused.caller_busy } : {}),
  });

/** Says the gauge line through `write` every `everyMs` (its timer never holds the process up) until stop(). `inFlight`: the
 *  work under way (loop-doing.ts). The monitor's histogram counts in ns and is reset at each line; with no sample yet, its
 *  figures are 0. The figures said are the delay alone (loopDelayMs). */
export function startServerGauge({ write, inFlight, everyMs = SERVER_GAUGE_EVERY_MS, fallbacks = () => readAheadFallbacks, shed }: { write: (line: string) => void; inFlight: () => number; everyMs?: number; fallbacks?: () => Readonly<Record<ReadAheadFallback, number>>; shed?: () => { reads: number; refused: Readonly<Record<ShedReason, number>> } }): { stop(): void } {
  const monitor = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  monitor.enable();
  let since = { ...fallbacks() };
  let shedSince = shed?.().refused;
  const ms = loopDelayMs;
  const timer = setInterval(() => {
    try {
      const memory = process.memoryUsage();
      const sampled = monitor.count > 0;
      const now = { ...fallbacks() };
      const readAhead = { missed: now.missed - since.missed, failed: now.failed - since.failed };
      since = now;
      const shedNow = shed?.();
      const shedLine = shedNow && shedSince ? { reads: shedNow.reads, refused: { loop_behind: shedNow.refused.loop_behind - shedSince.loop_behind, server_busy: shedNow.refused.server_busy - shedSince.server_busy, caller_busy: shedNow.refused.caller_busy - shedSince.caller_busy } } : undefined;
      shedSince = shedNow?.refused;
      write(serverGaugeLine({
        p50Ms: sampled ? ms(monitor.percentile(50)) : 0,
        p99Ms: sampled ? ms(monitor.percentile(99)) : 0,
        maxMs: sampled ? ms(monitor.max) : 0,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        rssBytes: memory.rss,
        inFlight: inFlight(),
        readAhead,
        ...(shedLine ? { shed: shedLine } : {}),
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
