// Loaded into the measured server (node --import), so any release can be measured as it was published: from `start` to
// `stop` (messages over the process's IPC channel) it records how long the event loop was held, the process's CPU time
// and peak memory, and a CPU profile when asked. It answers `stop` with the figures and writes the profile to a file.
//
// With LOAD_HOLD_MS and LOAD_HOLD_PATH (a regular expression over a request's path and query) set, each GET whose path
// matches holds the event loop for LOAD_HOLD_MS as its answer begins, if the answer is a success: a read whose work holds
// the loop, as a read of a run with a huge journal once did. A read the server refused, or one it answers with an error,
// holds nothing. The holds made are counted in the figures (`held_reads`).
import { writeFileSync } from "node:fs";
import { ServerResponse } from "node:http";
import { Session } from "node:inspector/promises";
import { performance } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";

const TICK_MS = 10;
/** A hold shorter than this is ordinary work, and is not kept. */
const HOLD_MS = 50;

const HOLD = Number(process.env.LOAD_HOLD_MS ?? 0);
const HOLD_PATH = process.env.LOAD_HOLD_PATH ? new RegExp(process.env.LOAD_HOLD_PATH) : undefined;
let heldReads = 0;
if (isMainThread && HOLD > 0 && HOLD_PATH) {
  const writeHead = ServerResponse.prototype.writeHead;
  ServerResponse.prototype.writeHead = function (status, ...rest) {
    if (status < 300 && this.req?.method === "GET" && HOLD_PATH.test(this.req.url ?? "")) {
      const until = performance.now() + HOLD;
      while (performance.now() < until);
      heldReads++;
    }
    return writeHead.call(this, status, ...rest);
  };
}

if (isMainThread && process.send) {
  let timer, heapTimer, heap, last, holds, cpu, elu, from, session, profileTo;
  const tick = () => {
    const now = performance.now();
    const held = now - last - TICK_MS;
    last = now;
    if (held >= HOLD_MS) holds.push(Math.round(held));
  };
  process.on("message", async (message) => {
    if (message?.probe === "start") {
      profileTo = message.profile;
      if (profileTo) {
        session = new Session();
        session.connect();
        await session.post("Profiler.enable");
        await session.post("Profiler.setSamplingInterval", { interval: 1_000 });
        await session.post("Profiler.start");
      }
      (heldReads = 0), (holds = []), (cpu = process.cpuUsage()), (elu = performance.eventLoopUtilization()), (from = last = performance.now());
      timer = setInterval(tick, TICK_MS);
      heap = 0;
      heapTimer = setInterval(() => (heap = Math.max(heap, process.memoryUsage().heapUsed)), 1_000);
      process.send({ probe: "started" });
    } else if (message?.probe === "stop") {
      tick();
      clearInterval(timer);
      clearInterval(heapTimer);
      const used = process.cpuUsage(cpu);
      const figures = { seconds: (performance.now() - from) / 1000, holds, cpu_s: (used.user + used.system) / 1e6, busy: performance.eventLoopUtilization(elu).utilization, peak_heap_mib: Math.round(heap / 1024 / 1024), peak_rss_mib: Math.round(process.resourceUsage().maxRSS / 1024), held_reads: heldReads };
      if (session) {
        const { profile } = await session.post("Profiler.stop");
        session.disconnect();
        writeFileSync(profileTo, JSON.stringify(profile));
      }
      process.send({ probe: "stopped", figures });
    }
  });
  // The channel never holds the server open.
  process.channel?.unref();
}
