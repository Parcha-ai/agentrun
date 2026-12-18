// A box that swaps a folder of a run's work/ for a link the moment a removal begins emptying it (forget-no-follow.test.mjs).
import { spawn } from "node:child_process";

/** A box in `work` that fills a folder `name` with `files` files, the canary's names among them, and watches it: the moment
 *  a removal has begun emptying it, it moves the folder aside and puts a link to `target` in its place, so a removal
 *  that listed the folder and removes each name by its path then removes the canary's. It marks `<name>.ready` once it
 *  watches. Stopped by its process group, which only its test started; and it goes by itself, from its watch loop or
 *  after its swap, once the process that started it is gone (its parent pid is no longer `parent`: a test process that
 *  died before stopping it) or at `deadline` (ms since the epoch), so a box is never left spinning a core. */
export const SWAP = `
const fs = require("node:fs");
const [work, name, target, count, parent, deadline] = process.argv.slice(1);
const orphaned = () => process.ppid !== Number(parent) || Date.now() > Number(deadline);
process.chdir(work);
fs.mkdirSync(name);
for (let i = 0; i < Number(count); i++) fs.writeFileSync(name + "/keep-" + i, "");
fs.writeFileSync(name + ".ready", "");
for (;;) {
  if (orphaned()) process.exit(0);
  try {
    if (fs.readdirSync(name).length < Number(count)) { fs.renameSync(name, name + ".d"); fs.symlinkSync(target, name); break; }
  } catch { break; }
}
setInterval(() => { if (orphaned()) process.exit(0); }, 100);`;

/** How long a box lives at most: far past any removal it watches. */
export const SWAP_LIFE_MS = 10 * 60_000;

/** The box, started in its own process group: it goes with this process, or after `lifeMs`. */
export function swapping(work, name, target, { files = 1000, lifeMs = SWAP_LIFE_MS } = {}) {
  return spawn(process.execPath, ["-e", SWAP, work, name, target, String(files), String(process.pid), String(Date.now() + lifeMs)], { stdio: "ignore", detached: true });
}

/** Stops `box` and everything it started. */
export const stop = (box) => {
  try {
    process.kill(-box.pid, "SIGKILL");
  } catch {}
};
