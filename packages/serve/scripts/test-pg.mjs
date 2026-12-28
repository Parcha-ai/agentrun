// `npm run test:pg`: the store's tests on Postgres. Every test file that opens the store through the tests' helpers
// (store-helpers, store-support, runner-support, store-target) runs with AGENTRUN_TEST_PG_URL set: the given one, or the
// local database `npm run test:pg:up` starts (test/pg/compose.yaml). `--shard=<k>/<n>` runs the k-th of n shares of those
// files (scripts/test-pg-files.mjs), as CI's Postgres job does, one share a job; without it every file runs. Other
// arguments go to node --test. Each test has 3 minutes (--test-timeout), so one that hangs fails by its name instead of
// holding the job to its own limit. A file exits once its tests are done (--test-force-exit): a store a test left open
// (its connections, which its end names: store-target.mjs) fails that test, and never holds the file open on its owner
// lock's connection until the job's limit.
// AGENTRUN_TEST_PG_FILES, `all` or test files separated by spaces (`test/a.test.mjs`), runs those of them alone: a pull
// request's CI sets it to the ones nearest its changes. A name that is no such file fails.
// After the run it prints every failed test and the totals, read from the run's results file, and fails a
// run whose results are not whole (scripts/test-run.mjs). AGENTRUN_TEST_RESULTS names a folder to keep them in.
// The line "most connections at once" says how many the database held at most, by file (scripts/test-pg-peak.mjs). The
// files of ALONE run after the others of their share, one at a time, their results in a folder of their own.
// Name multi-process Postgres tests *-pg.test.mjs so the splitter spreads them across CI shards.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseShard, pgTestFiles, shareOf } from "./test-pg-files.mjs";
import { countConnections } from "./test-pg-peak.mjs";
import { runTests } from "./test-run.mjs";

/** A stopgap: each of these has many stores open at once (most of them over 30 connections, by the line "most connections at once"),
 *  and a share's four files at a time then take the database over its limit of 100. */
const ALONE = ["answer-at-question", "message-at-approval", "message-at-stop", "question-beside-a-tool", "run-child-pinned-key"].map((name) => `test/${name}.test.mjs`);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const shardArgs = args.filter((arg) => arg.startsWith("--shard"));
let files = pgTestFiles(root);
const only = (process.env.AGENTRUN_TEST_PG_FILES || "all").trim();
if (only !== "all") {
  const wanted = only.split(/\s+/);
  const unknown = wanted.filter((file) => !files.includes(file));
  if (unknown.length) { console.error(`test-pg: AGENTRUN_TEST_PG_FILES names ${unknown.join(", ")}, not a test file that opens the store`); process.exit(2); }
  files = files.filter((file) => wanted.includes(file));
}
if (shardArgs.length) {
  let shard;
  try {
    if (shardArgs.length > 1) throw new Error(`--shard is given once, not ${shardArgs.length} times`);
    shard = parseShard(shardArgs[0]);
  } catch (error) { console.error(`test-pg: ${error.message}`); process.exit(2); }
  const all = files.length;
  files = shareOf(files, shard);
  console.log(`test-pg: share ${shard.k} of ${shard.n}: ${files.length} of the ${all} test files that open the store`);
  // A share with no file ran nothing: it fails, so a suite cut into more shares than it has files is seen.
  if (!files.length) { console.error(`test-pg: share ${shard.k} of ${shard.n} has no test file`); process.exit(1); }
}
const env = { ...process.env, AGENTRUN_TEST_PG_URL: process.env.AGENTRUN_TEST_PG_URL || ["postgres", `://agentrun:agentrun@127.0.0.1:${process.env.AGENTRUN_TEST_PG_PORT || "55433"}/agentrun`].join("") };
const alone = files.filter((file) => ALONE.includes(file));
// A share of those alone runs them as its files.
const apart = alone.length > 0 && alone.length < files.length;
if (apart) files = files.filter((file) => !ALONE.includes(file));
const counted = await countConnections(env.AGENTRUN_TEST_PG_URL, files);
// The exit code is set, not process.exit: that would drop what stdout has not written yet.
const flags = (atOnce) => ["--import=./test/fixtures/sqlite-guard-register.mjs", "--test-force-exit", `--test-concurrency=${atOnce}`, "--test-timeout=180000", ...args.filter((arg) => !shardArgs.includes(arg))];
process.exitCode = await runTests({ root, files, flags: flags(alone.length && !apart ? 1 : 4), env, folder: process.env.AGENTRUN_TEST_RESULTS });
console.log(await counted());
if (apart) {
  console.log(`test-pg: one at a time: ${alone.join(", ")}`);
  const countedAlone = await countConnections(env.AGENTRUN_TEST_PG_URL, alone);
  const folder = process.env.AGENTRUN_TEST_RESULTS && join(process.env.AGENTRUN_TEST_RESULTS, "alone");
  const code = await runTests({ root, files: alone, flags: flags(1), env, folder });
  process.exitCode ||= code;
  console.log(await countedAlone());
}
