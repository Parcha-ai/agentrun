// The package's test entry. Every `*.test.mjs` under test/, at any depth, runs in its own process. The suites that drive a real
// local Chrome (those that import test/fixtures/local-chrome.mjs) are split out: `npm test` runs the rest, `npm run test:chrome`
// runs only those, against the Chrome named by CHROME_PATH, and fails a test that cannot get one instead of skipping it.
//   node scripts/run-tests.mjs [--chrome] [--list] [--concurrency N] [<test file>...]
// Test files given (paths from the package, as --list prints them) run alone; one the mode would not run is refused.
// The files run in parallel, as many as node's test runner picks for the machine; --concurrency N (or TEST_CONCURRENCY=N, the flag wins)
// passes --test-concurrency=N to it, for a shared or busy machine. Neither given: node's default, which is what CI runs.
// AGENTRUN_TEST_RESULTS, set by this repository's CI, names a folder to keep each test's name, result and time in (results.ndjson, no other
// text), and a run that passed fails when a test file has no end there: node's runner counts a file that exits with 0 before its last test as passed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const chromeMode = process.argv.includes("--chrome");
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
  const at = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(at);
  return entry.isFile() && entry.name.endsWith(".test.mjs") ? [at] : [];
});
const needsChrome = (file) => /fixtures\/local-chrome\.mjs/.test(readFileSync(file, "utf8"));
const every = walk(join(ROOT, "test")).filter((file) => needsChrome(file) === chromeMode).map((file) => relative(ROOT, file));
const flagAt = process.argv.indexOf("--concurrency");
const given = process.argv.slice(2).filter((arg, i) => !arg.startsWith("--") && !(flagAt >= 0 && i + 2 === flagAt + 1));
const stray = given.filter((file) => !every.includes(file));
if (stray.length) { console.error(`not ${chromeMode ? "real-Chrome " : ""}test files of this package (--list names them): ${stray.join(", ")}`); process.exit(2); }
const files = given.length ? given : every;
if (!files.length) { console.error(`no ${chromeMode ? "real-Chrome " : ""}test files found`); process.exit(1); }
if (process.argv.includes("--list")) { console.log(files.join("\n")); process.exit(0); }
if (chromeMode && !process.env.CHROME_PATH) { console.error("test:chrome needs CHROME_PATH, the Chrome for Testing binary to drive"); process.exit(1); }
// CI_SHARD_LEFT_OPEN_MS, set beside it by CI's shard, ends a test file still open that long after its last test, as a failure.
// A test does not get the folder: one that runs a test runner itself keeps nothing in it.
const { AGENTRUN_TEST_RESULTS: folder, CI_SHARD_LEFT_OPEN_MS: leftOpenMs, ...inherited } = process.env;
const env = chromeMode ? { ...inherited, AGENTRUN_REQUIRE_LOCAL_CHROME: "1" } : inherited;
// The package's own test/preload.mjs, when it has one, is imported into each test file's process, as the harness's runner does: it gives a file
// a short private TMPDIR (Chrome aborts a singleton socket path past 107 bytes) and fails a file that leaves a process or a directory behind.
const preload = existsSync(join(ROOT, "test", "preload.mjs")) ? ["--import", join(ROOT, "test", "preload.mjs")] : [];
const wanted = flagAt >= 0 ? process.argv[flagAt + 1] : process.env.TEST_CONCURRENCY;
if (wanted !== undefined && wanted !== "" && !/^[1-9]\d*$/.test(wanted)) { console.error(`--concurrency / TEST_CONCURRENCY must be a positive integer, got "${wanted}"`); process.exit(2); }
const concurrency = wanted ? [`--test-concurrency=${wanted}`] : [];
// CI's own runner and its reader, loaded for CI alone.
const [{ leftOpenFlag, reporterFlags }, { describeResults, readResults }] = folder
  ? await Promise.all(["test-run.mjs", "test-run-results.mjs"].map((name) => import(`../../serve/scripts/${name}`))) : [{}, {}];
const kept = folder && resolve(folder, "results.ndjson");
if (kept) { mkdirSync(dirname(kept), { recursive: true }); writeFileSync(kept, ""); }
// Before the preload: node runs no root hook after one that throws, as the preload's check does.
const leftOpen = kept && leftOpenMs ? [leftOpenFlag(leftOpenMs)] : [];
const run = spawnSync(process.execPath, [...leftOpen, ...preload, "--test", ...concurrency, ...(kept ? reporterFlags("stdout", kept) : []), ...files], { cwd: ROOT, stdio: "inherit", env });
let status = run.status ?? 1;
if (kept) {
  const paths = files.map((file) => join(ROOT, file)), read = readResults(readFileSync(kept, "utf8"), paths);
  process.stdout.write(describeResults(read, paths));
  if (status === 0 && read.missing.length) status = 1;
}
// Not process.exit: that would drop what stdout has not written yet.
process.exitCode = status;
