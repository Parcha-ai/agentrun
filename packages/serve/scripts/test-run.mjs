// Runs test files with node --test, for scripts/test-pg.mjs and, as a command, for the test steps of CI that are no shard
// (scripts/ci-shard.mjs at the root reads a shard's results the same way):
//   node test-run.mjs [node flags] <files or globs, from this folder>
// node's runner writes its text to a file, never to this process's stdout: with --test-force-exit it waits for a file to be
// written out and not for a pipe, so a log that is read slowly lost the end of its output, the totals and failed tests
// with it. The text is copied to stdout as it grows; the results (scripts/test-run-reporter.mjs) are read once the run
// ended. AGENTRUN_TEST_RESULTS names a folder to keep the results in: names, results and times, never the text.
import { spawn } from "node:child_process";
import { closeSync, globSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isMain } from "../../../scripts/is-main.mjs";
import { describeResults, readResults } from "./test-run-results.mjs";

const beside = (name) => new URL(name, import.meta.url).href;

/** node's flags for a run that prints its text to `output` and writes its results to the file `results`; each error goes to
 *  stderr as its test fails. */
export const reporterFlags = (output, results) => [`--test-reporter=${beside("./test-run-reporter.mjs")}?results=${encodeURIComponent(results)}`, `--test-reporter-destination=${output}`];

/** node's flag that ends a test file still open `ms` after its last test, as a failure by its name. */
export const leftOpenFlag = (ms) => `--import=${beside("./test-run-left-open.mjs")}?ms=${ms}`;

/**
 * Runs `files` (paths from `root`, the package's folder) with node's `flags`. `folder` keeps the run's results.ndjson. The runner's own exit code, or 1 for a run that says it passed and
 * whose results are not whole: tests that may never have run are no pass.
 */
export async function runTests({ root, files, flags = [], env = process.env, folder }) {
  const own = mkdtempSync(join(tmpdir(), "test-run-")), kept = folder ? resolve(root, folder) : own;
  mkdirSync(kept, { recursive: true });
  const output = join(own, "output.txt"), results = join(kept, "results.ndjson");
  for (const file of [output, results]) writeFileSync(file, "");
  const fd = openSync(output, "r"), chunk = Buffer.alloc(1 << 16);
  const copy = () => { for (let read; (read = readSync(fd, chunk)) > 0;) process.stdout.write(Buffer.from(chunk.subarray(0, read))); };
  // A test that runs this script itself keeps nothing in this run's folder.
  const { AGENTRUN_TEST_RESULTS: _folder, ...inner } = env;
  const preload = flags.includes("--test-force-exit") ? [`--import=${beside("./test-run-output.mjs")}`] : [];
  const child = spawn(process.execPath, ["--test", ...flags, ...preload, ...reporterFlags(output, results), ...files], { cwd: root, env: inner, stdio: "inherit" });
  const timer = setInterval(copy, 250);
  const status = await new Promise((done, failed) => child.on("error", failed).on("close", done));
  clearInterval(timer);
  copy();
  closeSync(fd);
  const paths = files.map((file) => resolve(root, file));
  const read = readResults(readFileSync(results, "utf8"), paths, { filtered: flags.some((flag) => flag.startsWith("--test-name-pattern=")) });
  process.stdout.write(describeResults(read, paths));
  rmSync(own, { recursive: true, force: true });
  return status || (status === null || read.missing.length ? 1 : 0);
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2), root = process.cwd();
  const files = [...new Set(args.filter((arg) => !arg.startsWith("--")).flatMap((pattern) => globSync(pattern, { cwd: root })))].sort();
  if (!files.length) { console.error("test-run: no test file"); process.exit(1); }
  // The exit code is set, not process.exit: that would drop what stdout has not written yet.
  process.exitCode = await runTests({ root, files, flags: args.filter((arg) => arg.startsWith("--")), folder: process.env.AGENTRUN_TEST_RESULTS });
}
