// Runs test files for scripts/test-pg.mjs and answers its exit code. node's runner writes to two files, never to this
// process's stdout: with --test-force-exit it waits for a file to be written out and not for a pipe, so a log that is
// read slowly lost the end of its output, the totals and failed tests with it. The text is copied to stdout as it
// grows; the results (scripts/test-pg-reporter.mjs) are read once the run ended.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describeResults, readResults } from "./test-pg-results.mjs";

/**
 * Runs `files` (paths from `root`, the serve package). `args` go to node --test; `folder` keeps the run's output.txt and
 * results.ndjson, and without it they are removed. The runner's own exit code, or 1 for a run that says it passed and
 * whose results are not whole: tests that may never have run are no pass.
 */
export async function runTests({ root, files, args = [], env = process.env, folder }) {
  const kept = folder ? resolve(root, folder) : mkdtempSync(join(tmpdir(), "test-pg-"));
  mkdirSync(kept, { recursive: true });
  const output = join(kept, "output.txt"), results = join(kept, "results.ndjson");
  for (const file of [output, results]) writeFileSync(file, "");
  const fd = openSync(output, "r"), chunk = Buffer.alloc(1 << 16);
  const copy = () => { for (let read; (read = readSync(fd, chunk)) > 0;) process.stdout.write(Buffer.from(chunk.subarray(0, read))); };
  const child = spawn(process.execPath, ["--import=./test/fixtures/sqlite-guard-register.mjs", "--test", "--import=./scripts/test-pg-output.mjs",
    "--test-concurrency=4", "--test-timeout=180000", "--test-force-exit",
    "--test-reporter=spec", `--test-reporter-destination=${output}`,
    "--test-reporter=./scripts/test-pg-reporter.mjs", `--test-reporter-destination=${results}`,
    ...args, ...files], { cwd: root, env, stdio: "inherit" });
  const timer = setInterval(copy, 250);
  const status = await new Promise((done, failed) => child.on("error", failed).on("close", done));
  clearInterval(timer);
  copy();
  closeSync(fd);
  const paths = files.map((file) => resolve(root, file));
  const read = readResults(readFileSync(results, "utf8"), paths);
  process.stdout.write(describeResults(read, paths));
  if (!folder) rmSync(kept, { recursive: true, force: true });
  return status || (status === null || read.missing.length ? 1 : 0);
}
