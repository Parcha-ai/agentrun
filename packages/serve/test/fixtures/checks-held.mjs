// Checks of a file's text held until their time is up, for a test of a file that could not be checked in time. A limit of
// 1 ms alone is a race: with the test's own thread paused, the worker's answer is there first and the file is saved.
// Here the worker is never handed the check, so its limit ends it on a machine of any speed.
import { Worker } from "node:worker_threads";
import { heldCutMs, heldCutTime } from "../../dist/workspace/held-files.js";

const { postMessage } = Worker.prototype;

/** Until `t` ends, a check the runner's worker is asked for, of a file whose size `held` says yes to, is never answered
 *  and runs out of its time after 1 ms; any other is made as it is. `held` is asked at each check. A second call takes
 *  the first one's place. */
export function holdChecks(t, held) {
  heldCutTime.ms = (size) => (held(size) ? 1 : heldCutMs(size));
  Worker.prototype.postMessage = function (job, ...rest) {
    if (job?.kind === "data" && held(typeof job.data === "string" ? job.data.length : job.data.byteLength)) return;
    return postMessage.call(this, job, ...rest);
  };
  t.after(() => {
    heldCutTime.ms = heldCutMs;
    Worker.prototype.postMessage = postMessage;
  });
}
