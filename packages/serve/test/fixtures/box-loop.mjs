// A box loop for a test: a shell script that runs, as a run's own process would, until the test stops it. It is a
// process group of its own (so a stop kills the script and anything it started), and it never outlives the test's
// process: a watchdog in that group kills the group once the process that started it is gone. Without one, a test
// process killed mid-test (a timeout, a stopped run) never reaches its t.after, and the loop runs on under init.
import { spawn } from "node:child_process";

// $1 is the test's pid, $2 the script; the script is given the rest as $0, $1, ... as `sh -c script ...args` would be.
const WATCHED = 'p=$1; s=$2; shift 2; (while kill -0 "$p" 2>/dev/null; do sleep 1; done; kill -KILL 0) & exec /bin/sh -c "$s" "$@"';

/** Starts `script` with `args` ($0, $1, ...) in a process group of its own; returns the child, and `stop` kills its group. */
export function boxLoop(script, args = []) {
  const box = spawn("/bin/sh", ["-c", WATCHED, "box-watch", String(process.pid), script, ...args], { stdio: "ignore", detached: true });
  const stop = () => {
    try {
      process.kill(-box.pid, "SIGKILL");
    } catch {}
  };
  return { box, stop };
}
