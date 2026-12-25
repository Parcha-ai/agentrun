// Loaded in every test file's process of `npm run test:pg` (scripts/test-pg-run.mjs, `--import`). --test-force-exit ends
// that process as soon as its tests are done, and what is still queued for its stdout is dropped with it: results of
// tests that ran, a failed one's too. So each write to stdout finishes before it returns. The runner that reads it writes
// to files alone, so no test waits on whoever reads the log.
import { isMainThread } from "node:worker_threads";

// A process a test forks inherits --import, and is no test file.
if (isMainThread && process.env.NODE_TEST_CONTEXT && /\.test\.mjs$/.test(process.argv[1] ?? "")) process.stdout._handle?.setBlocking?.(true);
