// Loaded in every test file's process of a shard (scripts/ci-shard.mjs at the root, `--import` with `?ms=<n>`). A file whose
// tests have all ended and whose process is still there `ms` later ends with status 1, so it fails by its name. Without it
// such a file (a clean-up that failed left a server open, say) held its shard until the shard's own limit, about 20 min,
// and the files after it in the queue of node's runner were never read. A file that closes in time is not touched: the
// timer keeps no process alive.
import { readFileSync } from "node:fs";
import { after } from "node:test";
import { isMainThread } from "node:worker_threads";

/** Every process `pid` started that is still there, the deepest first; none where the kernel lists none. */
function startedBy(pid) {
  let listed;
  try { listed = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8"); } catch { return []; }
  return listed.trim().split(/\s+/).filter(Boolean).map(Number).flatMap((child) => [...startedBy(child), child]);
}

const ms = Number(new URL(import.meta.url).searchParams.get("ms"));
// A process a test forks inherits --import, and is no test file.
if (ms > 0 && isMainThread && process.env.NODE_TEST_CONTEXT && /\.test\.m?[jt]s$/.test(process.argv[1] ?? "")) {
  after(() => {
    setTimeout(() => {
      const kinds = [...new Set(process.getActiveResourcesInfo())].join(", ");
      const left = startedBy(process.pid);
      console.error(`test-run: LEFT OPEN ${process.argv[1]} was still there ${ms / 1000} s after its last test (${kinds || "nothing listed"}${left.length ? `; ${left.length} processes it started` : ""}); it is ended, and fails`);
      // One that holds this file's output would keep node's runner waiting for the file.
      for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch { /* it ended meanwhile */ }
      process.exit(1);
    }, ms).unref();
  });
}
