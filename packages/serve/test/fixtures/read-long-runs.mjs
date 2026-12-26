// A server process of its own that reads the runs named in argv, all at once: `<place> <now> <run>...` (storeOn's place).
// Prints how long each read took, and how much more memory the process held at its most than before them.
import { readFileSync, writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { runTimeline } from "../../dist/store-reads/journal.js";
import { runUsageOverStore } from "../../dist/run-usage.js";
import { storeOn } from "../store-helpers.mjs";

const [file, now, ...runs] = process.argv.slice(2);
const after = [];
const { store } = await storeOn({ after: (fn) => after.push(fn) }, { file, clock: { now: Number(now) }, role: "runner" });
const read = async (id) => {
  const out = {};
  for (const [what, each] of [["timeline", () => runTimeline(store, id, context)], ["usage", () => runUsageOverStore(store, id)]]) {
    const from = performance.now();
    await each();
    out[what] = Math.round(performance.now() - from);
  }
  return out;
};
/** A line of this process's status, in bytes: its memory now (VmRSS), its most since it was last reset (VmHWM). */
const memory = (name) => (process.platform === "linux" ? Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(readFileSync("/proc/self/status", "utf8"))[1]) * 1024 : 0);
// The code and the statements of these reads are loaded by a run that keeps nothing: they are no run's cost.
await read(runs.shift());
if (process.platform === "linux") writeFileSync("/proc/self/clear_refs", "5");
const before = memory("VmRSS");
const took = await Promise.all(runs.map(read));
console.log(JSON.stringify({ took, extra: memory("VmHWM") - before }));
for (const each of after) await each();
process.exit(0);
