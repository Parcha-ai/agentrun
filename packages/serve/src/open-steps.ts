// The steps open on this thread, and its memory, for a runner's stall profile (stall-profile.ts): what was under way when
// its loop was held. A module of its own, with no variable read and no worker, since a run's process loads the code that
// opens steps (synced-folder.ts) and none of the profile's.

/** How many open steps a runner's line names. */
const STEPS_NAMED = 5;
const MIB = 1024 * 1024;

/** A step open on this thread (a computer's folder sync): its run, its name, and its bytes so far (a sync's: what it has
 *  taken of its byte budget, each body's size at its header, before the body comes). */
export interface OpenStep {
  readonly run: string;
  readonly step: string;
  bytes: number;
}
/** The steps open now, oldest first. */
const openSteps = new Set<OpenStep>();

/** Opens `step` of run `run` until its close(). */
export function openStep(run: string, step: string): OpenStep & { close(): void } {
  const open = { run, step, bytes: 0, close: () => void openSteps.delete(open) };
  openSteps.add(open);
  return open;
}

/** This thread at one moment, for a runner's line: its open steps (the oldest STEPS_NAMED, each `run:step:bytes`), how
 *  many are open, its memory (resident, the JavaScript heap's used, and outside the heap: buffers), and, given
 *  `heldValues` (runner.ts Runner.heldValueCount), how many values its redactor holds: a count, never a value. Every held
 *  text is searched for each of them, so a hold that grows with the count is told from one that grows with a text. */
export function heldSnapshot(heldValues?: () => number): Record<string, string | number> {
  const steps: string[] = [];
  for (const { run, step, bytes } of openSteps) if (steps.push(`${run}:${step}:${bytes}`) >= STEPS_NAMED) break;
  const { rss, heapUsed, external } = process.memoryUsage();
  return { steps: steps.join(",") || "none", open: openSteps.size, rss_mib: Math.round(rss / MIB), heap_mib: Math.round(heapUsed / MIB), external_mib: Math.round(external / MIB), ...(heldValues ? { held_values: heldValues() } : {}) };
}
