// CI's test shards: `node scripts/ci-shard.mjs <shard>` runs one shard's tests, a command per suite, and fails if any
// failed. scripts/ci-plan.mjs names the shards (`<pool>-<k>`, the pools in scripts/ci-shards.json) and assigns each suite's
// files to them by time; every shard job plans every shard and fails unless they cover every test file once, so a new
// package or test file is tested without editing this file. `node scripts/ci-shard.mjs --list` prints each shard's
// commands. --matrix writes what the plan job hands on to GITHUB_OUTPUT: the test job's shard names, the any pool's plan, its
// shards that need the PDF and video tools, and the Postgres job's shares with the files they share (`all`, or a pull request's picks).
//
// A pull request's run sets CI_AFFECTED_BASE to a commit (ci.yml: HEAD^1, the merge commit's first parent). A pool
// scripts/ci-shards.json marks `"affected": true` then runs only the tests nearest the changes since it, shared out by time
// (scripts/ci-affected.mjs), or every test where the changes cannot be read, and a shard of it with nothing to run passes. The
// merge queue sets none and runs every test.
//
// Two limits make a stall fail by name, its log kept, before the test job's 36 minutes (ci.yml) cancel it:
// - A `node --test` a shard runs gets --test-timeout, 3 min (CI_SHARD_TEST_TIMEOUT_MS), unless its script sets its own.
//   Node 24 applies it to each test, not to a suite or a file: a test still running then fails, named. A test that hangs
//   (a child process that never exits) cost 10 min a shard at the old limit, and a rerun. Without their own `timeout` the
//   slowest tests on main's CI and the queue take up to 96 s, on GitHub's slower runners included; a test that needs
//   more says so with its own `timeout`, which holds (serve's key-refusal and redact work parts: up to 161 s, 10 min). The kill below names no test: on SIGTERM node --test 24 names the file still running, and
//   22 nothing.
// - A shard's suites get 24 min in all (CI_SHARD_TIMEOUT_MS): the suite still running then is killed with every process it
//   started, those after it are not run, and an ::error:: line names each. The slowest shard takes 5 min; the steps before this one, up to 3, and two tries at setting
//   Node up, up to 6 more.
// - With AGENTRUN_TEST_RESULTS, a test file whose tests and clean-up all ended and whose process stays alive is ended 2 min
//   later (CI_SHARD_LEFT_OPEN_MS), 6 min after its last test when its clean-up is not over, and fails by its name (packages/serve/scripts/test-run-left-open.mjs). It used to hold the shard
//   to the limit above.
// AGENTRUN_TEST_RESULTS names a folder for the results of each `node --test` suite, `<shard>.<suite>.ndjson`: every test's
// name, result and time, no other text (packages/serve/scripts/test-run-reporter.mjs). A suite that passes then has the end
// of each of its files there too: node's runner counts a file that exits with 0 before its last test as passed. A suite that
// runs as a whole gets a folder of its own there, `<shard>.<suite>`, by the same name, and its script does the same.
import { spawnArgv } from './npm-command.mjs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { commandsOf, pgShares, pgTests, readConfig, testMatrix, testShards, timingDrift } from './ci-plan.mjs';

const limit = (name, fallback) => {
  const value = process.env[name] ?? String(fallback);
  if (!/^[1-9]\d*$/.test(value)) { console.error(`${name} is a whole number of milliseconds, not "${value}"`); process.exit(2); }
  return Number(value);
};
const TEST_TIMEOUT_MS = limit('CI_SHARD_TEST_TIMEOUT_MS', 3 * 60_000);
const SHARD_TIMEOUT_MS = limit('CI_SHARD_TIMEOUT_MS', 24 * 60_000);
const LEFT_OPEN_MS = limit('CI_SHARD_LEFT_OPEN_MS', 2 * 60_000);

const root = process.cwd();
const [wanted] = process.argv.slice(2);
let config, timings;
// Ends once what was written has left: process.exit() drops what a pipe whose reader is behind has not taken yet.
const end = async (status) => {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((resolve) => { stream.write('', resolve); })));
  process.exit(status);
};
try { ({ config, timings } = readConfig(root)); } catch (error) { console.error(`ci-shard: ${error.message}`); process.exit(1); }
const matrix = wanted === '--matrix';
const expected = process.env.CI_ANY_PLAN;
const base = expected === 'full' ? undefined : process.env.CI_AFFECTED_BASE || undefined;
let affected;
// Only a shard of an affected pool reads the changes (--list shows every shard): another runs every test of its own.
if (base && (matrix || wanted === '--list' || config.pools?.[String(wanted).replace(/-\d+$/, '')]?.affected === true)) {
  // Only the plan job can fall back for every worker at once.
  try { affected = (await import('./ci-affected.mjs')).affectedSince(root, base); } catch (error) {
    const why = `the tests the changes since ${base} reach cannot be worked out: ${error.message}`;
    if (!matrix) { console.error(`ci-shard: ${why}`); process.exit(1); }
    affected = { full: why };
  }
}
let shards;
try { shards = testShards(root, { config, timings, affected: affected?.full ? undefined : affected }); } catch (error) { console.error(`ci-shard: ${error.message}`); process.exit(1); }
// A worker that reads a different diff (even one giving the same count) could silently miss another worker's
// tests. Compare the ordered assignments, including shard boundaries, before starting any command.
const any = Object.values(shards).filter((shard) => shard.pool === 'any');
const fingerprint = any[0]?.affected
  ? createHash('sha256').update(JSON.stringify(any.map((shard) => shard.units.map((unit) => unit.id)))).digest('hex')
  : 'full';
if (matrix) {
  if (affected?.full) console.log(`ci-shard: every test runs: ${affected.full}`);
  // The package consumers (the packages and source shards) run on a pull request that reaches them, and always in the queue.
  let consumers, pg = { shares: pgShares(), files: 'all' };
  if (affected && !affected.full) {
    const [{ affectedPg }, { jobsFor }] = await Promise.all([import('./ci-affected.mjs'), import('./ci-changes.mjs')]);
    const { jobs } = jobsFor({ event: 'pull_request', changed: affected.changed });
    consumers = ['packages', 'source'].filter((name) => jobs[name]);
    const every = await pgTests(root), picked = affectedPg(affected, every);
    if (picked.length < every.length) pg = { shares: pgShares({ picked, timings }), files: picked.map((file) => file.replace('packages/serve/', '')).join(' ') };
  }
  // The any pool's shards that get the PDF and video tools: in the queue every one, on a pull request one with a test its
  // changes picked that names them (a suite run whole is not read, so it counts as naming them). The tests every change
  // runs need none: a few mention ffmpeg, and skip the one check that plays a file with it. ci-affected.mjs is read only for a
  // pull request's picks, as it needs TypeScript, which the queue's plan job does not install.
  const reads = affected && !affected.full ? (await import('./ci-affected.mjs')).namesDocumentTools : undefined;
  const needsTools = (unit) => unit.kind !== 'file' || (affected.near.has(unit.path) && reads(root, unit.path));
  const toolShards = Object.entries(shards).filter(([, shard]) => shard.pool === 'any' && (!reads || !shard.affected || shard.units.some(needsTools))).map(([name]) => name);
  const output = `test_shards=${JSON.stringify(testMatrix(shards, consumers))}\nany_plan=${fingerprint}\ntool_shards=${JSON.stringify(toolShards)}\npg_shards=${JSON.stringify(pg.shares)}\npg_files=${pg.files}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  process.stdout.write(output);
  await end(0);
}
if (shards[wanted]?.pool === 'any' && expected !== undefined && expected !== fingerprint) {
  console.error(`ci-shard: ${wanted} disagrees with the plan job's test assignments`);
  process.exit(1);
}
const commands = (shard) => commandsOf(shard.suites, shard.units, { timeoutMs: TEST_TIMEOUT_MS }).map(({ command }) => command);
// A command as the log shows it, one a shell runs as it is.
const shown = (command) => command.map((arg) => (arg === process.execPath ? 'node' : /\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');

if (wanted === '--list') {
  for (const [name, shard] of Object.entries(shards)) console.log(`${name} (${shard.seconds} s modelled): ${commands(shard).map(shown).join('; ')}`);
  await end(0);
}
const shard = shards[wanted];
if (!shard) { console.error(`usage: node scripts/ci-shard.mjs <${Object.keys(shards).join('|')}> | --list | --matrix`); process.exit(2); }
if (affected?.full) console.log(`ci-shard: every test runs: ${affected.full}`);
else if (shard.affected) {
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  console.log(`::group::ci-shard: what the ${count(affected.changed.length, 'path', 'paths')} changed since ${base} reach`);
  for (const { path, kinds, note } of affected.paths) {
    const parts = [...Object.entries(kinds).map(([kind, n]) => `${n} by ${kind}`), ...(note ? [note] : [])];
    console.log(`  ${path}: ${parts.join('; ')}`);
  }
  if (affected.slow.length) console.log(`  left to the merge queue for their length: ${affected.slow.join(', ')}`);
  console.log('::endgroup::');
  for (const warning of affected.warnings) console.log(`::warning::ci-shard: ${warning}`);
  const picked = Object.values(shards).filter((other) => other.pool === shard.pool).reduce((sum, other) => sum + other.units.length, 0);
  console.log(`ci-shard: the ${shard.pool} pool runs the ${count(picked, 'test file or suite', 'test files and suites')} nearest these changes, not every one; the merge queue runs every test`);
}
if (!commands(shard).length) {
  if (shard.affected) { console.log(`ci-shard: ${wanted} has nothing to run: the plan gave it none of the tests these changes reach`); await end(0); }
  console.error(`shard ${wanted} has nothing to run`);
  process.exit(1);
}
console.log(`ci-shard: ${wanted} runs ${shard.units.length} test files and suites, ${shard.seconds} s modelled`);

// Each command, and for a suite whose results are kept the file they go to and the test files it runs.
const { AGENTRUN_TEST_RESULTS: folder, ...env } = process.env;
let work = commands(shard).map((command) => ({ command, name: shown(command) }));
let results;
if (folder) {
  const [{ leftOpenFlag, reporterFlags }, reader] = await Promise.all(['test-run.mjs', 'test-run-results.mjs'].map((name) => import(`../packages/serve/scripts/${name}`)));
  results = reader;
  mkdirSync(resolve(root, folder), { recursive: true });
  const folderOf = (suite) => resolve(root, folder, `${wanted}.${suite.replace(/[^\w.-]+/g, '-').replace(/^-/, '')}`);
  const fileOf = (suite) => `${folderOf(suite)}.ndjson`;
  const whole = new Set(shard.suites.filter((suite) => suite.whole).map((suite) => suite.name));
  const reporters = (suite) => [...reporterFlags('stdout', fileOf(suite)), leftOpenFlag(LEFT_OPEN_MS)].map((flag) => `'${flag}'`);
  work = commandsOf(shard.suites, shard.units, { timeoutMs: TEST_TIMEOUT_MS, reporters })
    .map(({ suite, command, files }, at) => ({ ...work[at], command, ...(files && { kept: fileOf(suite), files: files.map((file) => join(root, file)) }),
      ...(whole.has(suite) && { own: { AGENTRUN_TEST_RESULTS: folderOf(suite), CI_SHARD_LEFT_OPEN_MS: String(LEFT_OPEN_MS) } }) }));
  for (const { kept } of work) if (kept) writeFileSync(kept, '');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A signal to a command's process group; false when nothing in it is left.
const signalGroup = (pid, signal) => { try { process.kill(-pid, signal); return true; } catch { return false; } };

// The command runs in a process group of its own, so a kill reaches every process it started (npm, its shell, node --test
// and each test file's process), not npm alone, which would leave the suite running. Its exit status, the signal that ended
// it ('SIGKILL'), or 'killed' when it was still running after `ms`.
async function run(command, ms, own) {
  const child = spawnArgv(command, { stdio: 'inherit', detached: true, env: { ...env, ...own } });
  // The one way a command is stopped, by the limit or by a cancel: `signal` to its group (on SIGTERM node --test prints its
  // summary), SIGKILL to what is left 10 s on. Begun once; a second caller waits on the first.
  let stopping;
  const stop = (signal) => (stopping ??= (async () => {
    signalGroup(child.pid, signal);
    for (const until = Date.now() + 10_000; Date.now() < until && signalGroup(child.pid, 0);) await sleep(100);
    signalGroup(child.pid, 'SIGKILL');
  })());
  // A Ctrl-C or a cancel that reaches this process stops the command, which no longer shares its process group, then ends
  // this process with the signal's status; nothing after it runs.
  let cancelled;
  const forward = (signal) => { cancelled ??= stop(signal).then(() => process.exit(128 + constants.signals[signal])); };
  process.on('SIGINT', forward).on('SIGTERM', forward);
  let timer;
  const status = await Promise.race([once(child, 'exit').then(([code, signal]) => code ?? signal), new Promise((resolve) => { timer = setTimeout(resolve, ms, 'killed'); })]);
  clearTimeout(timer);
  if (status === 'killed') await stop('SIGTERM');
  if (cancelled) await cancelled;
  process.off('SIGINT', forward).off('SIGTERM', forward);
  return status;
}

const minutes = (ms) => Number((ms / 60_000).toFixed(1));
const ends = Date.now() + SHARD_TIMEOUT_MS;
const failed = [];
let skippedWhole = 0;
const shardStarted = Date.now();
for (const { command, name, kept, files, own } of work) {
  if (Date.now() >= ends) {
    console.log(`::error::ci-shard: ${name} was not run: the shard's ${minutes(SHARD_TIMEOUT_MS)}-minute limit had passed`);
    failed.push(name);
    continue;
  }
  console.log(`::group::${name}`);
  const started = Date.now();
  let status = await run(command, ends - started, own);
  if (kept) {
    const read = results.readResults(readFileSync(kept, 'utf8'), files);
    process.stdout.write(results.describeResults(read, files));
    skippedWhole += read.skipped.length;
    if (status === 0 && read.missing.length) status = 'not whole';
  }
  console.log('::endgroup::');
  // A failed suite says how, so one ended by a signal before it printed anything is not an empty group in the log.
  if (status === 'killed') console.log(`::error::ci-shard: ${name} ran ${minutes(Date.now() - started)} min and was killed at the shard's ${minutes(SHARD_TIMEOUT_MS)}-minute limit`);
  else if (status === 'not whole') console.log(`::error::ci-shard: ${name} passed, but not every test file ran to its end (test-run: INCOMPLETE, above)`);
  else if (typeof status === 'string') console.log(`::error::ci-shard: ${name} was ended by ${status}`);
  else if (status !== 0) console.log(`::error::ci-shard: ${name} exited with status ${status}`);
  if (status !== 0) failed.push(name);
}
// Its time against its model, whatever the result: a shard far over it means scripts/ci-timings.json is stale. ci.yml sets
// CI_SHARD_UNTIMED_RUNNER on GitHub's runners, which the weights were not measured on.
const took = Math.round((Date.now() - shardStarted) / 1000);
console.log(`ci-shard: ${wanted} ran ${took} s, modelled ${shard.seconds} s`);
const drift = timingDrift(wanted, shard.seconds, took, { untimedRunner: Boolean(process.env.CI_SHARD_UNTIMED_RUNNER) });
if (drift) console.log(drift);
if (process.env.AGENTRUN_TEST_RESULTS) console.log(`ci-shard: ${wanted} had ${skippedWhole} test files skipped whole (test-run: SKIPPED WHOLE, above)`);
if (failed.length) { console.error(`failed: ${failed.join(', ')}`); await end(1); }
