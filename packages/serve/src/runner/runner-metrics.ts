// A runner's metrics as log lines, in the server's one log format (print.ts logLine: `at=<ISO> event=<name> key=value`),
// so a log-based metric counts them or reads a figure from them with no metrics server. Runner names, run ids, epochs,
// causes and numbers only: never a prompt, a key, a path or a customer's word. Ten lines:
//
// - `runner_claimed runner run epoch from`, one per claim; `took_over=1` when it took the run over from a runner whose
//   lease ran out (`lost_runner`, that runner): the run's earlier runner died or lost its claim.
// - `runner_hand_back runner run epoch cause`, one per run the runner gave back still running (runner.ts HandBackCause:
//   drain, interrupted, end_retry, give_back), and `cause=claim_lost` with `why` (fenced, not_renewed) for a claim it lost,
//   with `late_ms` for not_renewed: how late its loss deadline fired (a held event loop fires it late), and `revive`
//   (window, threw, fenced) when the renew after that late deadline gave up (runner.ts revive).
// - `runner_claim_revived runner run epoch late_ms`, one per claim whose loss deadline fired late and that the one renew
//   after it kept (runner.ts revive).
// - `runner_drained runner ms held left`, once per close that held a run: how long the drain took, how many runs it began
//   with and how many it handed back at its end.
// - `runner_gauge runner active slots rss_mib loop_delay_ms`, every RUNNER_GAUGE_EVERY_MS while the runner runs: the runs
//   it holds, the most it holds at once, its process's resident memory, and the longest its event loop was held over the
//   interval (its renews wait as long). In a container with a memory limit, `mem_mib mem_limit_mib mem_pct` too: what the
//   container holds as its OOM kill reads it, its limit, and the share (memory-pressure.ts containerMemory). From 85% the
//   runner claims nothing (memory-pressure.ts memoryGate), and a share past 80% is worth an alert before the OOM kill.
// - `runner_census runner run ms files bytes capped`, one per census made: at a run's end, and with `retry=1` for the one
//   retry after an end that made none, once it is written in the marker's place. `ms` how long it took, `files` and
//   `bytes` what it read, `capped=1` when a cap cut the walk short (2,000 files, 64 MiB, a file past 256 KiB, a folder
//   past the list's depth: run-census.ts CensusTally).
// - `runner_census_failed runner run cause ms files bytes`, one per end that made no census (runner.ts census-failed: the
//   error's code or name, "timeout", or "unscanned" / "uncovered" / "locked" / "uncounted" when no count can be made over an earlier end's
//   marker): that end writes "unscanned" and the run's files are withheld after it. `ms` how long the end waited,
//   `files` and `bytes` what the count had read by then. Any of these is worth an alert: a runner that can't count a
//   run's files (its Archil key, its disk) fails every end the same way.
// - `runner_census_retry_failed runner run cause ms files bytes`, when that one retry made no census either or could not
//   write it (`cause=moved`: a message or a later census replaced the marker first). Its own event, so the count of
//   `runner_census_failed` stays one per end.
// - `runner_run_lost_too_often runner run epoch lost`, one per run ended failed at a claim because its turn had lost
//   its runner `lost` times in a row (runner.ts lostInARow): a turn that takes runners down. Worth an alert too.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { type LineLevel, outLine } from "../line-out.js";
import { logLine } from "../print.js";
import { stepLine } from "../step-marks.js";
import { type ContainerMemory, memoryPct } from "./memory-pressure.js";
import type { RunnerEvent } from "./runner.js";
import type { KeeperLine } from "./renew-keeper.js";

/** How often a runner says its gauge line. */
export const RUNNER_GAUGE_EVERY_MS = 60_000;

/** The writer of a runner's gauge lines, the runner subcommand's (main.ts) and a runner's beside a server (beside.ts): each
 *  line on stdout, or through `onLine` when the runner beside is handed one, and a log record at info, one a
 *  RUNNER_GAUGE_EVERY_MS per runner, so a held event loop (`loop_delay_ms`) shows where the logs go. */
export const gaugeWriter = (onLine?: (line: string, level: LineLevel | null) => void) => (line: string): void => (onLine ? onLine(line, "info") : outLine(line, "info"));

/** The keeper's lines (renew-keeper.ts): `runner_renew_keeper` with what it did, a warning when it renewed in the held
 *  loop's place (`kept`, with how long the loop had been held) or failed (`error`). */
export const keeperLine = (runner: string) => (line: KeeperLine): void => {
  if (line.kind === "ready") return outLine(logLine("runner_renew_keeper", { runner, state: "ready" }), "info");
  if (line.kind === "kept") return outLine(logLine("runner_renew_keeper", { runner, state: "kept", claims: line.claims, renewed: line.renewed, fenced: line.fenced, busy: line.busy, held_ms: line.heldMs }), "warn");
  outLine(logLine("runner_renew_keeper", { runner, state: "error", error: line.message }), "warn");
};

const MIB = 1024 * 1024;

/** The metric line of runner `runner`'s `event`, or undefined for an event that is none (a run's start and end have their
 *  own lines: print.ts runLine; an error is said as trouble: main.ts troubleLine). */
export function metricLine(runner: string, event: RunnerEvent): string | undefined {
  switch (event.type) {
    case "claimed": {
      const { claim } = event;
      return logLine("runner_claimed", { runner, run: claim.runId, epoch: claim.epoch, from: claim.from, ...(claim.lost ? { took_over: 1, lost_runner: claim.lost.runner } : {}) });
    }
    case "handed-back":
      return logLine("runner_hand_back", { runner, run: event.runId, epoch: event.epoch, cause: event.cause });
    case "claim-lost":
      return logLine("runner_hand_back", { runner, run: event.runId, epoch: event.epoch, cause: "claim_lost", why: event.why === "not-renewed" ? "not_renewed" : event.why, ...(event.lateMs === undefined ? {} : { late_ms: Math.round(event.lateMs) }), ...(event.revive === undefined ? {} : { revive: event.revive }) });
    case "claim-revived":
      return logLine("runner_claim_revived", { runner, run: event.runId, epoch: event.epoch, late_ms: Math.round(event.lateMs) });
    case "drained":
      return logLine("runner_drained", { runner, ms: event.ms, held: event.held, left: event.left });
    case "lost-too-often":
      return logLine("runner_run_lost_too_often", { runner, run: event.runId, epoch: event.epoch, lost: event.lost });
    case "census-failed":
      return logLine("runner_census_failed", { runner, run: event.runId, cause: event.cause, ms: event.ms, files: event.files, bytes: event.bytes, level: "warn" });
    case "step":
      // A run's step mark the runner says itself (step-marks.ts): the one step line every site says, no runner field.
      return stepLine(event.runId, event.step, event.ms, event.fields, event.at);
    case "census":
      return logLine("runner_census", { runner, run: event.runId, ms: event.ms, files: event.files, bytes: event.bytes, capped: event.capped ? 1 : 0, ...(event.retry ? { retry: 1 } : {}) });
    case "census-retry-failed":
      return logLine("runner_census_retry_failed", { runner, run: event.runId, cause: event.cause, ms: event.ms, files: event.files, bytes: event.bytes, level: "warn" });
    default:
      return undefined;
  }
}

/** The gauge line: `active` runs held of `slots`, `rssBytes` as MiB, and the event loop's longest delay over the
 *  gauge's interval in whole ms (`loop_delay_ms`): a loop held that long held its runner's renews as long. With the
 *  container's `memory`, what it holds and its limit in MiB and its share of the limit in whole percent. With `memEnds`,
 *  how many runs the runner has ended for its memory since it started (`mem_ends`, memory-pressure.ts memoryEnder). */
export const gaugeLine = (runner: string, active: number, slots: number, rssBytes: number, loopDelayMs: number, memory?: ContainerMemory, memEnds?: number): string =>
  logLine("runner_gauge", {
    runner,
    active,
    slots,
    rss_mib: Math.round(rssBytes / MIB),
    loop_delay_ms: Math.round(loopDelayMs),
    ...(memory ? { mem_mib: Math.round(memory.usedBytes / MIB), mem_limit_mib: Math.round(memory.limitBytes / MIB), mem_pct: Math.round(memoryPct(memory)) } : {}),
    ...(memEnds !== undefined ? { mem_ends: memEnds } : {}),
  });

/** How finely the gauge's monitor samples the event loop's delay (perf_hooks monitorEventLoopDelay), in ms. */
const LOOP_DELAY_RESOLUTION_MS = 20;

/** Says runner `runner`'s gauge line through `write` every `everyMs` (its timer never holds the process up) until stop().
 *  `loopDelayMs`: the event loop's longest delay since the line before (a test's); by default a perf_hooks monitor's
 *  max over the interval, reset at each line. `memory`: the container's memory at each line (main.ts gives
 *  memory-pressure.ts containerMemory); none by default. `memoryEnds`: the runs ended for memory so far (main.ts gives
 *  its memoryEnder's count); none by default. */
export function startRunnerGauge({ runner, held, slots, write, everyMs = RUNNER_GAUGE_EVERY_MS, rssBytes = () => process.memoryUsage.rss(), loopDelayMs, memory = () => undefined, memoryEnds }: { runner: string; held: () => number; slots: number; write: (line: string) => void; everyMs?: number; rssBytes?: () => number; loopDelayMs?: () => number; memory?: () => ContainerMemory | undefined; memoryEnds?: () => number }): { stop(): void } {
  const monitor = loopDelayMs ? undefined : monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  monitor?.enable();
  // The histogram counts in ns, and its max is 0 until it has a sample.
  const delayMs = loopDelayMs ?? (() => {
    const max = monitor!.max / 1e6;
    monitor!.reset();
    return max;
  });
  const timer = setInterval(() => {
    try {
      write(gaugeLine(runner, held(), slots, rssBytes(), delayMs(), memory(), memoryEnds?.()));
    } catch {
      // A gauge it could not read or write never stops the runner.
    }
  }, everyMs);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      monitor?.disable();
    },
  };
}
