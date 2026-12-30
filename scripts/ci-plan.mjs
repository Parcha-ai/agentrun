// CI's test plan: every test suite of the repository, its files, and their assignment to shards by time.
//
// A suite is a workspace's `test` script or one of the root scripts scripts/ci-shards.json names. A suite whose script is
// `node --test [--test-concurrency=<n>] [--test-timeout=<ms>] <files or globs>`, or `vitest --run`, is split
// by file; any other script ci-shards.json lists under `whole` runs as it is, as one unit. A script of any other shape is
// refused, so a script that changes shape is looked at here instead of running unseen.
//
// `plan(units, n)` assigns units to n shards, longest first, each to the shard it lengthens least. A shard's time is modelled
// per suite as node --test runs it: the files in sorted order, as many at once as its concurrency, each starting when one
// ends, so a long file that sorts late starts late; and no less than its files' total over its measured parallelism, which
// is what a suite's CPU-bound files keep up with on the runner's 4 CPUs when they fill its slots (a suite of another
// runner: its longest file or that total, whichever is more). The
// weights come from scripts/ci-timings.json (seconds on the Blacksmith runners that run the merge queue's shards and this
// repository's own pull requests', from CI's own logs: `node scripts/ci-timings.mjs`). GitHub's runners, where main and
// a fork's pull request run, take the same files in other proportions, so the plan is balanced for Blacksmith. A file it does not list weighs its suite's median; nothing is dropped for a missing weight.
// The plan is a pure function of the checkout, so every job of a run computes the same one.
//   node scripts/ci-plan.mjs [--pool <name>]   prints the test shards and their modelled seconds
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMain } from './is-main.mjs';
import { npmSpawnSync } from './npm-command.mjs';

/** scripts/ci-shards.json (pools, shard counts, root suites, whole suites) and scripts/ci-timings.json under `root`. */
export function readConfig(root) {
  const config = JSON.parse(readFileSync(join(root, 'scripts', 'ci-shards.json'), 'utf8'));
  const timingsPath = join(root, 'scripts', 'ci-timings.json');
  const timings = existsSync(timingsPath) ? JSON.parse(readFileSync(timingsPath, 'utf8')) : {};
  return { config, timings: { files: {}, parallelism: {}, walls: {}, typecheck: {}, ...timings } };
}

const FILE = /^[\w./@-]+$/;
const nodeTest = /^node --test((?: (?:--test-(?:concurrency|timeout)=\d+|--import=[\w./-]+))*)((?: (?:'[\w./*-]+'|[\w./*-]+))+)$/;
const VITEST = 'vitest --run';

function listed(command, cwd, what) {
  const done = npmSpawnSync(['exec', '-c', command], { cwd, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`${what}: \`${command}\` exited ${done.status ?? done.signal}: ${(done.stderr || '').trim().split('\n').slice(-3).join(' / ')}`);
  const files = done.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const file of files) if (!FILE.test(file)) throw new Error(`${what}: \`${command}\` printed "${file}", not a plain path`);
  return [...new Set(files)].sort();
}

/**
 * Every suite: `{ name, workspace, cwd, files, whole, run(files, { timeoutMs }) }`. `cwd` is relative to `root`; `files`
 * relative to `cwd`, sorted. `run` gives the command for some of the files (all of a whole suite): `npm exec` in the
 * suite's directory with npm's PATH, as `npm run` gives it. `timeoutMs` adds --test-timeout to a `node --test` that sets
 * none, and `reporters` its reporter flags to a `node --test` (`node: true`). `only` keeps the workspaces it names (and no root suite).
 */
export function readSuites(root, { config, only } = {}) {
  config ??= readConfig(root).config;
  const whole = config.whole ?? {};
  const suites = [];
  const add = (name, workspace, cwd, text) => {
    if (whole[name] !== undefined) {
      if (whole[name] !== text) throw new Error(`${name}'s test script, ${JSON.stringify(text)}, is not the one scripts/ci-shards.json runs as a whole (${JSON.stringify(whole[name])}); update it there`);
      const where = workspace ? ['-w', workspace] : [];
      suites.push({ name, workspace, cwd, files: [], whole: true, run: () => ['npm', 'run', workspace ? 'test' : name, ...where] });
      return;
    }
    const exec = (command) => ['npm', 'exec', ...(workspace ? ['-w', workspace] : []), '-c', command];
    const shape = nodeTest.exec(text);
    if (shape) {
      const flags = shape[1].trim();
      const concurrency = Number(/--test-concurrency=(\d+)/.exec(flags)?.[1] ?? NODE_TEST_CONCURRENCY);
      const patterns = shape[2].trim().split(/\s+/).map((pattern) => pattern.replace(/^'|'$/g, ''));
      const files = [...new Set(patterns.flatMap((pattern) => globSync(pattern, { cwd: join(root, cwd) })))].sort();
      if (!files.length) throw new Error(`${name}'s test script, ${JSON.stringify(text)}, matches no file`);
      for (const file of files) if (!FILE.test(file)) throw new Error(`${name}: the test file "${file}" is not a plain path`);
      suites.push({
        name, workspace, cwd, files, whole: false, node: true, concurrency,
        run: (some, { timeoutMs, reporters = [] } = {}) => {
          const timeout = timeoutMs && !/--test-timeout=/.test(flags) ? [`--test-timeout=${timeoutMs}`] : [];
          return exec(['node --test', ...timeout, ...(flags ? [flags] : []), ...reporters, ...some].join(' '));
        },
      });
      return;
    }
    if (text === VITEST && workspace) {
      const files = listed('vitest list --filesOnly', join(root, cwd), name);
      if (!files.length) throw new Error(`${name}: vitest lists no test file`);
      suites.push({ name, workspace, cwd, files, whole: false, run: (some) => exec([VITEST, ...some].join(' ')) });
      return;
    }
    throw new Error(`${name}'s test script, ${JSON.stringify(text)}, is neither \`node --test [--test-concurrency=<n>] [--test-timeout=<ms>] <files>\`, \`${VITEST}\`, nor one scripts/ci-shards.json runs as a whole; add it to one of them`);
  };
  for (const dir of readdirSync(join(root, 'packages')).sort()) {
    const path = join(root, 'packages', dir, 'package.json');
    if (!existsSync(path)) continue;
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    if (manifest.scripts?.test === undefined || (only && !only.includes(manifest.name))) continue;
    add(manifest.name, manifest.name, `packages/${dir}`, manifest.scripts.test);
  }
  if (!only) {
    const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts ?? {};
    for (const name of config.rootSuites ?? []) {
      if (scripts[name] === undefined) throw new Error(`scripts/ci-shards.json names the root script ${name}, which package.json does not have`);
      add(name, undefined, '.', scripts[name]);
    }
  }
  return suites;
}

const median = (values) => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const DEFAULT_FILE_SECONDS = 5;
const DEFAULT_WHOLE_SECONDS = 60;
const DEFAULT_TYPECHECK_SECONDS = 10;
const DEFAULT_PARALLELISM = 2;
// node --test's own concurrency where a script sets none: the runner's CPUs less one, 3 on the 4-CPU Blacksmith runners the
// weights are measured on. A constant, not os.availableParallelism(), so every job plans the same shards.
const NODE_TEST_CONCURRENCY = 3;

/**
 * The units of `suites`: each file of a split suite, each whole suite, and with `typecheck` a type-check of each workspace
 * it names. `{ id, suite, file, seconds, parallelism, slots }`: `id` is unique, `file` is relative to the root (a whole suite
 * and a type-check have none), `seconds` the unit's own time, `slots` a node --test suite's concurrency (none for another).
 */
export function unitsOf(suites, timings, { typecheck = [] } = {}) {
  const units = [];
  for (const suite of suites) {
    if (suite.whole) {
      units.push({ id: `suite:${suite.name}`, suite: suite.name, kind: 'whole', seconds: timings.walls[suite.name] ?? DEFAULT_WHOLE_SECONDS, parallelism: 1 });
      continue;
    }
    const paths = suite.files.map((file) => (suite.cwd === '.' ? file : `${suite.cwd}/${file}`));
    const fallback = median(paths.map((path) => timings.files[path]).filter((seconds) => seconds !== undefined)) ?? DEFAULT_FILE_SECONDS;
    const parallelism = timings.parallelism[suite.name] ?? DEFAULT_PARALLELISM;
    const slots = suite.concurrency === undefined ? {} : { slots: suite.concurrency };
    suite.files.forEach((file, index) => units.push({ id: `file:${paths[index]}`, suite: suite.name, kind: 'file', file, path: paths[index], seconds: timings.files[paths[index]] ?? fallback, parallelism, ...slots }));
  }
  for (const name of typecheck) units.push({ id: `typecheck:${name}`, suite: `typecheck:${name}`, kind: 'typecheck', workspace: name, seconds: timings.typecheck[name] ?? DEFAULT_TYPECHECK_SECONDS, parallelism: 1 });
  return units;
}

// Each command a shard starts costs a few seconds (npm, the runner's own start) whatever it runs.
const COMMAND_SECONDS = 2;
// Each file node --test runs holds a slot a little longer than its tests take (its process's start and imports), which a
// file's weight, its tests' total, leaves out. A quarter second is what CI's shards fit: it matters for a shard of hundreds
// of small files.
const FILE_SECONDS = 0.25;

/** When the last of `queue` ends, run in its order `slots` at a time, each starting when one ends: node --test's schedule. */
function makespan(queue, slots) {
  const ends = new Array(Math.min(slots, queue.length)).fill(0);
  for (const { seconds } of queue) {
    let free = 0;
    for (let i = 1; i < ends.length; i++) if (ends[i] < ends[free]) free = i;
    ends[free] += seconds;
  }
  return Math.max(0, ...ends);
}

// A suite's units in one shard. node --test sorts the files it is given (a string sort), so the queue is kept in that
// order; on CI's runners the main suites' longest files sort late in some shards and early in others, which a model of
// longest-file-or-total-over-parallelism cannot tell apart (it put shards 130 s to 224 s at one modelled 184 s).
const emptyGroup = (unit) => ({ max: 0, sum: 0, count: 0, parallelism: unit.parallelism, slots: unit.slots, queue: [] });
function grow(group, unit) {
  const queue = group.slots === undefined ? group.queue : [...group.queue];
  if (group.slots !== undefined) {
    let at = queue.length;
    while (at > 0 && queue[at - 1].file > unit.file) at--;
    queue.splice(at, 0, { file: unit.file, seconds: unit.seconds + FILE_SECONDS });
  }
  return { ...group, max: Math.max(group.max, unit.seconds), sum: group.sum + unit.seconds, count: group.count + 1, queue };
}
const groupSeconds = (group) => {
  if (!group.count) return 0;
  if (group.slots !== undefined) return COMMAND_SECONDS + Math.max(makespan(group.queue, group.slots), (group.sum + group.count * FILE_SECONDS) / group.parallelism);
  return COMMAND_SECONDS + Math.max(group.max, group.sum / Math.min(group.parallelism, group.count));
};

/**
 * The ::warning line for a shard that ran more than a quarter and more than a minute over its model, else undefined. Its
 * weights are CI's own times, and a file that grows (release-preflight.test.mjs went 152 s to 257 s in a day) makes its
 * shard the run's slowest while the plan still reads balanced; the warning says so in the run that shows it. A minute
 * is a runner's noise. `untimedRunner` is a runner the weights were not measured on (GitHub's, for main and a fork's pull
 * request): a shard over its model there says nothing about the weights, so it never warns.
 */
export function timingDrift(name, modelled, seconds, { untimedRunner = false } = {}) {
  if (untimedRunner || seconds - modelled <= 60 || seconds <= modelled * 1.25) return undefined;
  return `::warning title=ci-timings.json is stale::${name} ran ${seconds} s, modelled ${modelled} s: refresh scripts/ci-timings.json from CI's job logs and kept results (node scripts/ci-timings.mjs <job log>... <results>.ndjson...), and split a test file that alone is near a shard's time`;
}

/** The modelled seconds of a set of units, summed over their suites: a node --test suite's files as it schedules them, or
 *  their total over its parallelism if that is more; another suite's longest unit or that total, whichever is more. */
export function modelSeconds(units) {
  const groups = new Map();
  for (const unit of units) groups.set(unit.suite, grow(groups.get(unit.suite) ?? emptyGroup(unit), unit));
  return [...groups.values()].reduce((total, group) => total + groupSeconds(group), 0);
}

/**
 * `units` in `n` shards: longest first (ties by id), each to the shard whose modelled time it raises least (ties to the
 * first). Returns `[{ units, seconds }]`, n of them. Deterministic, and every unit is in exactly one shard.
 */
export function plan(units, n) {
  if (!Number.isInteger(n) || n < 1) throw new Error(`a plan needs a whole number of shards, not ${n}`);
  const ids = new Set();
  for (const unit of units) { if (ids.has(unit.id)) throw new Error(`the unit ${unit.id} appears twice`); ids.add(unit.id); }
  const shards = Array.from({ length: n }, () => ({ units: [], groups: new Map(), seconds: 0 }));
  const order = [...units].sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const unit of order) {
    let best;
    for (const shard of shards) {
      const group = shard.groups.get(unit.suite) ?? emptyGroup(unit);
      const grown = grow(group, unit);
      const seconds = shard.seconds - groupSeconds(group) + groupSeconds(grown);
      if (!best || seconds < best.seconds - 1e-9) best = { shard, grown, seconds };
    }
    best.shard.units.push(unit);
    best.shard.groups.set(unit.suite, best.grown);
    best.shard.seconds = best.seconds;
  }
  return shards.map(({ units: assigned, seconds }) => ({ units: assigned.sort((a, b) => (a.id < b.id ? -1 : 1)), seconds: Math.round(seconds) }));
}

/** Fails unless `shards` hold every unit of `units` exactly once: no unit dropped, none run twice. */
export function checkCover(units, shards) {
  const seen = new Map();
  shards.forEach((shard, index) => { for (const unit of shard.units) seen.set(unit.id, [...(seen.get(unit.id) ?? []), index + 1]); });
  const missing = units.filter((unit) => !seen.has(unit.id)).map((unit) => unit.id);
  const twice = [...seen].filter(([, at]) => at.length > 1).map(([id, at]) => `${id} (shards ${at.join(', ')})`);
  const extra = [...seen.keys()].filter((id) => !units.some((unit) => unit.id === id));
  const problems = [...missing.map((id) => `${id} is in no shard`), ...twice.map((what) => `${what} is in more than one shard`), ...extra.map((id) => `${id} is not a unit of the suites`)];
  if (problems.length) throw new Error(`the shards do not cover the suites once:\n${problems.join('\n')}`);
}

/**
 * The repository's test-shard pools: `{ <pool>: { shards, suites } }`, each suite in exactly one pool. A pool without
 * `suites` in ci-shards.json takes every suite no other pool names, so a new workspace is tested without an edit.
 */
export function pools(suites, config) {
  const entries = Object.entries(config.pools ?? {});
  const named = new Map();
  for (const [pool, { suites: names = [] }] of entries) {
    for (const name of names) {
      if (named.has(name)) throw new Error(`the suite ${name} is in the pools ${named.get(name)} and ${pool}`);
      if (!suites.some((suite) => suite.name === name)) throw new Error(`the pool ${pool} names ${name}, which is not a suite`);
      named.set(name, pool);
    }
  }
  const rest = entries.filter(([, pool]) => !pool.suites);
  if (rest.length !== 1) throw new Error(`exactly one pool takes every suite no other pool names (it has no "suites"); scripts/ci-shards.json has ${rest.length}`);
  return Object.fromEntries(entries.map(([pool, { shards, suites: names }]) => [pool, { shards, suites: suites.filter((suite) => (names ? names.includes(suite.name) : !named.has(suite.name))) }]));
}

// Round the selected work to the nearest minute, targeting a minute per worker. Even one changed file can
// reach enough tests to fill the pool. Keep one worker for an empty selection.
function affectedCount(units, limit) {
  return Math.min(limit, Math.max(1, Math.round(modelSeconds(units) / 60)));
}

/**
 * The test shards: `{ '<pool>-<k>': { pool, suites, units, seconds, affected } }`, every pool planned, the cover checked.
 * With `affected` (scripts/ci-affected.mjs: `{ files, suites }`, the test files a pull request reaches and the suites they
 * are in), a pool ci-shards.json marks `"affected": true` keeps only those units (a whole suite when it has a picked file)
 * before it is planned, so its shards share them by time; every other pool keeps all of its own.
 */
export function testShards(root, { config, timings, affected } = {}) {
  if (!config || !timings) { const read = readConfig(root); config ??= read.config; timings ??= read.timings; }
  for (const [pool, { affected: flag }] of Object.entries(config.pools ?? {})) {
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error(`the pool ${pool}'s "affected" is true or false, not ${JSON.stringify(flag)}`);
  }
  const byPool = pools(readSuites(root, { config }), config);
  // A file a named pool's suite lists (a root suite pins serve's workflow tests to lean) is that pool's alone: the pool that
  // takes the rest drops it from its own suite, so the shards run it once.
  const pathOf = (suite, file) => (suite.cwd === '.' ? file : `${suite.cwd}/${file}`);
  const pinned = new Set();
  for (const [pool, { suites }] of Object.entries(byPool)) if (config.pools[pool].suites) for (const suite of suites) for (const file of suite.files) pinned.add(pathOf(suite, file));
  for (const [pool, entry] of Object.entries(byPool)) {
    // A pull request rarely starts the lean pool, so its affected pool runs a picked file that pool pins.
    if (config.pools[pool].suites || (affected && config.pools[pool].affected)) continue;
    entry.suites = entry.suites.map((suite) => (suite.whole ? suite : { ...suite, files: suite.files.filter((file) => !pinned.has(pathOf(suite, file))) })).filter((suite) => suite.whole || suite.files.length);
  }
  const shards = {};
  for (const [pool, { shards: n, suites }] of Object.entries(byPool)) {
    const only = Boolean(affected && config.pools[pool].affected);
    const units = unitsOf(suites, timings).filter((unit) => !only || (unit.kind === 'whole' ? affected.suites.has(unit.suite) : affected.files.has(unit.path)));
    const assigned = plan(units, only ? affectedCount(units, n) : n);
    // Files that run concurrently can fit beside a long file without lengthening its shard.
    const planned = only && units.length ? assigned.filter((shard) => shard.units.length) : assigned;
    checkCover(units, planned);
    planned.forEach((shard, index) => { shards[`${pool}-${index + 1}`] = { pool, suites, affected: only, ...shard }; });
  }
  return shards;
}

/** The test job's matrix before release-only exclusions: the checks, the package `consumers`, and every shard but the lean
 *  pool's, which run in test-lean. */
export function testMatrix(shards, consumers = ['packages', 'source']) {
  return ['checks', ...consumers, ...Object.keys(shards).filter((name) => shards[name].pool !== 'lean')];
}

/** The Postgres job's jobs when it runs every file, and the most it is given: one for each multi-process test (*-pg.test.mjs). */
export const PG_SHARDS = 10;

/** Every serve test file that opens the store (packages/serve/scripts/test-pg-files.mjs), from the root; none without serve. */
export async function pgTests(root) {
  if (!existsSync(join(root, 'packages', 'serve', 'scripts', 'test-pg-files.mjs'))) return [];
  const { pgTestFiles } = await import(pathToFileURL(join(root, 'packages', 'serve', 'scripts', 'test-pg-files.mjs')));
  return pgTestFiles(join(root, 'packages', 'serve')).map((file) => `packages/serve/${file}`);
}

/** The Postgres job's matrix, `<k>/<n>` per job: PG_SHARDS shares of every file, or enough for `picked` at about a minute of
 *  tests each (four files at once, about 2.7 of them on the runner's 4 CPUs), and none for no file. */
export function pgShares({ picked, timings } = {}) {
  let n = PG_SHARDS;
  if (picked) {
    const total = picked.reduce((sum, file) => sum + (timings.files[file] ?? DEFAULT_FILE_SECONDS), 0);
    n = Math.min(PG_SHARDS, picked.length, Math.max(1, Math.round(total / 2.7 / 60)));
  }
  return Array.from({ length: n }, (_, index) => `${index + 1}/${n}`);
}

/** The commands that run `units` of `suites`: one per suite, its files together, in suite order; type-checks first. A
 *  `node --test` suite's has its `files`, from the root, and the flags `reporters` gives for the suite's name. */
export function commandsOf(suites, units, { timeoutMs, reporters, typecheck = (name) => ['npm', 'run', 'typecheck', '-w', name] } = {}) {
  const commands = units.filter((unit) => unit.kind === 'typecheck').map((unit) => ({ suite: unit.suite, command: typecheck(unit.workspace) }));
  for (const suite of suites) {
    const mine = units.filter((unit) => unit.suite === suite.name && unit.kind !== 'typecheck');
    if (!mine.length) continue;
    const files = mine.map((unit) => unit.file);
    commands.push({
      suite: suite.name, command: suite.whole ? suite.run() : suite.run(files, { timeoutMs, reporters: reporters?.(suite.name) }),
      ...(suite.node && { files: files.map((file) => join(suite.cwd, file)) }),
    });
  }
  return commands;
}

if (isMain(import.meta)) {
  const root = process.cwd();
  const { config, timings } = readConfig(root);
  const args = process.argv.slice(2);
  const poolAt = args.indexOf('--pool');
  const show = (name, shard) => console.log(`${name}: ${shard.seconds} s modelled, ${shard.units.length} units: ${[...new Set(shard.units.map((unit) => unit.suite))].join(', ')}`);
  for (const [name, shard] of Object.entries(testShards(root, { config, timings }))) if (poolAt < 0 || shard.pool === args[poolAt + 1]) show(name, shard);
}
