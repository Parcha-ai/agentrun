// Loaded in every test file's process of a shard (scripts/ci-shard.mjs at the root, `--import` with `?ms=<n>`; a suite that
// starts its own runner, pi-browser's, adds it itself). A file whose
// tests and clean-up have all ended and whose process is still there `ms` later ends with status 1, so it fails by its name;
// one whose clean-up is not over, or failed, gets three times that from its last test. Without it
// such a file (a clean-up that failed left a server open, say) held its shard until the shard's own limit, about 20 min,
// and the files after it in the queue of node's runner were never read. A file that closes in time is not touched: the
// timer keeps no process alive.
import { AsyncResource } from "node:async_hooks";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { after } from "node:test";
import { isMainThread } from "node:worker_threads";

const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const numbered = (path) => { try { return readdirSync(path).filter((name) => /^\d+$/.test(name)); } catch { return []; } };

/** The processes `pid` started: each of its threads lists its own (a worker's child is in the worker's list). A kernel that
 *  keeps no such lists has each process's parent in its stat, after the command's last `)`. */
function childrenOf(pid) {
  if (existsSync(`/proc/${process.pid}/task/${process.pid}/children`)) return numbered(`/proc/${pid}/task`).flatMap((thread) => read(`/proc/${pid}/task/${thread}/children`).split(" ").filter(Boolean).map(Number));
  return numbered("/proc").map(Number).filter((each) => { const stat = read(`/proc/${each}/stat`); return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === pid; });
}
/** Every process `pid` started that is still there, the deepest first; none on a system without /proc. */
const startedBy = (pid) => childrenOf(pid).flatMap((child) => [...startedBy(child), child]);

const ms = Number(new URL(import.meta.url).searchParams.get("ms"));
// A process a test forks inherits --import, and is no test file.
if (ms > 0 && isMainThread && process.env.NODE_TEST_CONTEXT && /\.test\.m?[jt]s$/.test(process.argv[1] ?? "")) {
  /** Ends the file `late` ms from now, if it is still there. */
  const endIn = (late, since) => setTimeout(() => {
    const kinds = [...new Set(process.getActiveResourcesInfo())].join(", ");
    const left = startedBy(process.pid);
    console.error(`test-run: LEFT OPEN ${process.argv[1]} was still there ${late / 1000} s after its last test${since} (${kinds || "nothing listed"}${left.length ? `; ${left.length} processes it started` : ""}); it is ended, and fails`);
    // One that holds this file's output would keep node's runner waiting for the file.
    for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch { /* it ended meanwhile */ }
    process.exit(1);
  }, late).unref();
  // This `after` runs first, before the file's own, whose work is no fault of the file. One added now, from the file's own
  // context, runs last. When one of the file's fails, node runs none behind it: then the longer bound stands.
  const file = new AsyncResource("test-run-left-open");
  after(() => {
    const cleaning = endIn(3 * ms, ", its clean-up not over");
    file.runInAsyncScope(() => after(() => { clearTimeout(cleaning); endIn(ms, " and its clean-up"); }));
  });
}
