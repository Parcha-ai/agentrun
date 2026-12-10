// The thread that watches the server's event loop for stall-profile.ts, and profiles the server's thread while its loop is
// held. It reads the count the server's thread keeps; a count that stands still is a held loop.
import { Session } from "node:inspector/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { stallProfileLine, type StallProfileWatch } from "./stall-profile.js";

const LOOK_MS = 100;
/** How often V8 samples the thread (µs): a hold of a second is 200 samples. */
const SAMPLE_US = 5_000;

const { beat, afterMs, forMs, everyMs, event, fields } = workerData as StallProfileWatch;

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
  // The line is made here, so the thread that was held is handed a few words and not the profile.
  const line = stallProfileLine(await profiled(), now - turned, event, fields);
  if (line) parentPort!.postMessage(line);
  await sleep(Math.max(0, everyMs - (performance.now() - now)));
  (count = Atomics.load(beat, 0)), (turned = looked = performance.now());
}
