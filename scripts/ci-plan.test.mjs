// The test plan: a made-up repository's suites, their units and the shards they land in (longest first, each unit once,
// the same plan every time), then this repository's own: every test file in one shard, and ci.yml's matrices in step
// with scripts/ci-shards.json.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isAlias, parse, parseDocument } from 'yaml';
import { PG_SHARDS, pgShares, checkCover, commandsOf, modelSeconds, plan, pools, readConfig, readSuites, testMatrix, testShards, timingDrift, unitsOf } from './ci-plan.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'ci-plan-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); };
const unit = (id, seconds, suite = 's', parallelism = 1) => ({ id, suite, kind: 'file', file: id, seconds, parallelism });
const ids = (shard) => shard.units.map((u) => u.id);

/** A repository: workspaces { dir: [name, test script, files] }, root scripts, and ci-shards.json. */
function repo(name, { workspaces = {}, scripts = {}, files = [], config = {} }) {
  const root = join(scratch, name);
  write(join(root, 'package.json'), { name, private: true, workspaces: ['packages/*'], scripts });
  mkdirSync(join(root, 'packages'), { recursive: true });
  for (const [dir, [pkg, script, tests]] of Object.entries(workspaces)) {
    write(join(root, 'packages', dir, 'package.json'), { name: pkg, scripts: script === undefined ? {} : { test: script } });
    for (const file of tests) write(join(root, 'packages', dir, file), '');
  }
  for (const file of files) write(join(root, file), '');
  write(join(root, 'scripts/ci-shards.json'), { pools: { any: { shards: 1 } }, ...config });
  return root;
}

test('the plan puts the longest units first, each on the shard it lengthens least, and every unit in exactly one shard', () => {
  const units = [unit('a', 10), unit('b', 9), unit('c', 8), unit('d', 2), unit('e', 2), unit('f', 1)];
  const shards = plan(units, 3);
  assert.deepEqual(shards.map(ids), [['a', 'f'], ['b', 'e'], ['c', 'd']]);
  checkCover(units, shards);
  assert.deepEqual(plan([...units].reverse(), 3).map(ids), shards.map(ids), 'the order units come in does not change the plan');
  assert.deepEqual(plan(units, 1).map(ids), [['a', 'b', 'c', 'd', 'e', 'f']]);
  assert.equal(plan(units, 8).filter((shard) => !shard.units.length).length, 2, 'more shards than units leaves some empty');
  assert.throws(() => plan([unit('a', 1), unit('a', 2)], 2), /the unit a appears twice/);
  assert.throws(() => plan(units, 0), /a whole number of shards/);
});

test("a node --test suite's files in one shard take as long as node schedules them: sorted, its concurrency at a time", () => {
  const file = (id, seconds) => ({ ...unit(id, seconds, 'serve', 4), slots: 2 });
  // A 100 s file that sorts first starts at once and the short ones share the other slot; one that sorts last starts when the
  // short ones have held both slots for 40 s. Each file holds its slot a quarter second past its tests. The
  // longest-file-or-total-over-parallelism model reads 100 s either way.
  const short = [1, 2, 3, 4].map((n) => file(`m-${n}`, 20));
  assert.equal(modelSeconds([file('a-long', 100), ...short]), 2 + 100.25);
  assert.equal(modelSeconds([...short, file('z-long', 100)]), 2 + 40.5 + 100.25);
  assert.equal(modelSeconds([...short, file('z-long', 100)].map(({ slots, ...rest }) => rest)), 2 + 100);
  // Slots are not CPUs: eight 20 s files in eight slots take their total over the suite's parallelism of 4, not 20 s.
  assert.equal(modelSeconds([1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ ...file(`c-${n}`, 20), slots: 8 }))), 2 + (8 * 20.25) / 4);
  // Planned: beside a long file that sorts first the short ones cost nothing; beside one that sorts last they do, so one goes
  // to the other shard.
  const others = [unit('x', 60, 'other'), unit('y', 50, 'other')];
  assert.deepEqual(plan([file('a-long', 100), ...short, ...others], 2).map(ids), [['a-long', 'm-1', 'm-2', 'm-3', 'm-4'], ['x', 'y']]);
  const late = plan([file('z-long', 100), ...short, ...others], 2);
  assert.deepEqual(late.map(ids), [['m-1', 'm-2', 'm-3', 'z-long'], ['m-4', 'x', 'y']]);
  assert.deepEqual(late.map((shard) => shard.seconds), [Math.round(2 + 20.25 + 100.25), Math.round(2 + 20.25 + 2 + 110)]);
});

test('a suite takes its script\'s --test-concurrency, or node\'s default on the 4-CPU runners where it sets none', () => {
  const root = repo('slots', {
    workspaces: { a: ['a', "node --test --test-concurrency=8 'test/*.test.mjs'", ['test/one.test.mjs']], b: ['b', 'node --test test/*.test.mjs', ['test/b.test.mjs']] },
  });
  assert.deepEqual(unitsOf(readSuites(root), readConfig(root).timings).map((u) => [u.id, u.slots]), [['file:packages/a/test/one.test.mjs', 8], ['file:packages/b/test/b.test.mjs', 3]]);
});

test('a suite script\'s --import is carried into every shard command that runs its files', () => {
  const root = repo('imports', {
    workspaces: { a: ['@x/a', "node --test --test-concurrency=8 --import=./test/hook.mjs 'test/*.test.mjs'", ['test/one.test.mjs', 'test/two.test.mjs']] },
  });
  const suites = readSuites(root);
  const units = unitsOf(suites, readConfig(root).timings);
  assert.deepEqual(commandsOf(suites, units.filter((u) => u.id === 'file:packages/a/test/one.test.mjs')).map((c) => c.command), [['npm', 'exec', '-w', '@x/a', '-c', 'node --test --test-concurrency=8 --import=./test/hook.mjs test/one.test.mjs']]);
});

test("a suite node --test does not schedule takes its longest file or its files' total over its parallelism, whichever is more", () => {
  // One suite of parallelism 4: a 100 s file and four 20 s files fit under the long one; a second suite adds its own time.
  const serve = [unit('long', 100, 'serve', 4), ...[1, 2, 3, 4].map((n) => unit(`short-${n}`, 20, 'serve', 4))];
  assert.equal(modelSeconds(serve), 2 + 100);
  assert.equal(modelSeconds([...serve, ...[5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((n) => unit(`short-${n}`, 20, 'serve', 4))]), 2 + 420 / 4);
  assert.equal(modelSeconds([...serve, unit('other', 30, 'other')]), 2 + 100 + 2 + 30);
  // Two shards: the short files of the long one's suite go beside it, where they cost nothing, before a shard of their own.
  const shards = plan([...serve, unit('x', 60, 'other'), unit('y', 50, 'other')], 2);
  assert.deepEqual(shards.map(ids), [['long', 'short-1', 'short-2', 'short-3', 'short-4'], ['x', 'y']]);
});

test('a file with no timing weighs its suite\'s median, a suite with none a default, a whole suite its wall; nothing is dropped', () => {
  const root = repo('weights', {
    workspaces: { a: ['a', "node --test 'test/*.test.mjs'", ['test/one.test.mjs', 'test/two.test.mjs', 'test/three.test.mjs', 'test/new.test.mjs']], b: ['b', 'node --test test/*.test.mjs', ['test/b.test.mjs']], w: ['w', 'node scripts/run.mjs', []] },
    config: { whole: { w: 'node scripts/run.mjs' } },
  });
  const timings = { files: { 'packages/a/test/one.test.mjs': 10, 'packages/a/test/two.test.mjs': 30, 'packages/a/test/three.test.mjs': 40, 'packages/gone/test/x.test.mjs': 99 }, parallelism: { a: 3 }, walls: { w: 77 }, typecheck: { a: 4 } };
  const units = unitsOf(readSuites(root), timings, { typecheck: ['a', 'b'] });
  const by = Object.fromEntries(units.map((u) => [u.id, [u.seconds, u.parallelism]]));
  assert.deepEqual(by, {
    'file:packages/a/test/new.test.mjs': [30, 3], 'file:packages/a/test/one.test.mjs': [10, 3], 'file:packages/a/test/three.test.mjs': [40, 3], 'file:packages/a/test/two.test.mjs': [30, 3],
    'file:packages/b/test/b.test.mjs': [5, 2], 'suite:w': [77, 1], 'typecheck:a': [4, 1], 'typecheck:b': [10, 1],
  });
});

test('a split suite runs its files with its own flags, --test-timeout added only where its script sets none; a whole suite as it is', () => {
  const root = repo('commands', {
    workspaces: { a: ['@x/a', "node --test --test-concurrency=8 'test/*.test.mjs' 'test/deep/*.test.mjs'", ['test/one.test.mjs', 'test/deep/two.test.mjs']], b: ['@x/b', 'node --test --test-timeout=240000 test/*.test.ts', ['test/b.test.ts']], w: ['@x/w', 'node scripts/run.mjs', []], none: ['@x/none', undefined, []] },
    scripts: { 'test:release': 'node --test scripts/*.test.mjs' },
    files: ['scripts/r.test.mjs'],
    config: { whole: { '@x/w': 'node scripts/run.mjs' }, rootSuites: ['test:release'] },
  });
  const suites = readSuites(root);
  assert.deepEqual(suites.map((s) => [s.name, s.cwd, s.files]), [['@x/a', 'packages/a', ['test/deep/two.test.mjs', 'test/one.test.mjs']], ['@x/b', 'packages/b', ['test/b.test.ts']], ['@x/w', 'packages/w', []], ['test:release', '.', ['scripts/r.test.mjs']]]);
  const units = unitsOf(suites, readConfig(root).timings, { typecheck: ['@x/a'] });
  assert.deepEqual(commandsOf(suites, units, { timeoutMs: 600000 }).map((c) => c.command), [
    ['npm', 'run', 'typecheck', '-w', '@x/a'],
    ['npm', 'exec', '-w', '@x/a', '-c', 'node --test --test-timeout=600000 --test-concurrency=8 test/deep/two.test.mjs test/one.test.mjs'],
    ['npm', 'exec', '-w', '@x/b', '-c', 'node --test --test-timeout=240000 test/b.test.ts'],
    ['npm', 'run', 'test', '-w', '@x/w'],
    ['npm', 'exec', '-c', 'node --test --test-timeout=600000 scripts/r.test.mjs'],
  ]);
  assert.deepEqual(commandsOf(suites, units.filter((u) => u.id === 'file:packages/a/test/one.test.mjs')).map((c) => c.command), [['npm', 'exec', '-w', '@x/a', '-c', 'node --test --test-concurrency=8 test/one.test.mjs']], 'no limit unless asked');
  assert.deepEqual(readSuites(root, { only: ['@x/b'] }).map((s) => s.name), ['@x/b'], 'only: those workspaces, no root suite');
});

test('a script of another shape, a whole suite whose script changed, a glob that matches nothing or a missing root script is refused', () => {
  const refused = (name, options, pattern) => assert.throws(() => readSuites(repo(name, options)), pattern);
  refused('chained', { workspaces: { a: ['a', "node --test 'test/*.test.mjs' && echo done", ['test/a.test.mjs']] } }, /a's test script, "node --test 'test\/\*\.test\.mjs' && echo done", is neither/);
  refused('changed', { workspaces: { w: ['w', 'node scripts/run.mjs --fast', []] }, config: { whole: { w: 'node scripts/run.mjs' } } }, /w's test script, "node scripts\/run\.mjs --fast", is not the one scripts\/ci-shards\.json runs as a whole/);
  refused('empty', { workspaces: { a: ['a', "node --test 'test/*.test.mjs'", []] } }, /a's test script, "node --test 'test\/\*\.test\.mjs'", matches no file/);
  refused('rootless', { config: { rootSuites: ['test:release'] } }, /names the root script test:release, which package.json does not have/);
});

test('each suite is in one pool, and the pool without a list takes every other suite, a new one too', () => {
  const suites = ['a', 'b', 'c', 'new'].map((name) => ({ name }));
  const byPool = pools(suites, { pools: { one: { shards: 2, suites: ['a'] }, rest: { shards: 3 } } });
  assert.deepEqual(Object.fromEntries(Object.entries(byPool).map(([pool, { shards, suites: s }]) => [pool, [shards, s.map((x) => x.name)]])), { one: [2, ['a']], rest: [3, ['b', 'c', 'new']] });
  assert.throws(() => pools(suites, { pools: { one: { suites: ['a'] }, two: { suites: ['a'] }, rest: {} } }), /the suite a is in the pools one and two/);
  assert.throws(() => pools(suites, { pools: { one: { suites: ['a'] } } }), /exactly one pool takes every suite no other pool names/);
  assert.throws(() => pools(suites, { pools: { one: { suites: ['gone'] }, rest: {} } }), /the pool one names gone, which is not a suite/);
});

test('a shard that runs a quarter and a minute over its model warns that ci-timings.json is stale, naming it; one within either does not', () => {
  // any-2 on 11-04: modelled 275 s, its tests ran 398 s, from a timings file a day old.
  assert.match(timingDrift('any-2', 275, 398), /^::warning title=ci-timings\.json is stale::any-2 ran 398 s, modelled 275 s: refresh scripts\/ci-timings\.json from CI's job logs and kept results \(node scripts\/ci-timings\.mjs <job log>\.\.\. <results>\.ndjson\.\.\.\)/);
  assert.equal(timingDrift('any-1', 275, 335), undefined, 'a minute over is a runner\'s noise');
  assert.equal(timingDrift('any-1', 20, 70), undefined, 'under a minute over, however many times its model');
  assert.equal(timingDrift('any-1', 400, 470), undefined, 'over by a minute but under a quarter');
  assert.equal(timingDrift('any-1', 275, 100), undefined, 'faster than its model');
  assert.equal(timingDrift('any-2', 275, 398, { untimedRunner: true }), undefined, 'on a runner the weights were not measured on');
});

test('a cover that drops a unit, runs one twice or adds one is refused, naming it', () => {
  const units = [unit('a', 1), unit('b', 1)];
  assert.throws(() => checkCover(units, [{ units: [units[0]] }]), /b is in no shard/);
  assert.throws(() => checkCover(units, [{ units }, { units: [units[1]] }]), /b \(shards 1, 2\) is in more than one shard/);
  assert.throws(() => checkCover(units, [{ units: [...units, unit('c', 1)] }]), /c is not a unit of the suites/);
});

const root = fileURLToPath(new URL('..', import.meta.url));

test("this repository's shards cover every test file of every suite once, and ci.yml's jobs list every shard", () => {
  const { config } = readConfig(root);
  const suites = readSuites(root, { config });
  const shards = testShards(root);
  const files = (list) => [...new Set(list.filter((u) => u.kind !== 'typecheck').map((u) => u.id))].sort();
  assert.deepEqual(files(Object.values(shards).flatMap((s) => s.units)), files(unitsOf(suites, readConfig(root).timings)));
  const workflow = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const leanShards = Object.keys(shards).filter((name) => name.startsWith('lean-'));
  const testJob = workflow.jobs.test, leanTests = workflow.jobs['test-lean'];
  assert.equal(testJob.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.test_shards) }}');
  const job = workflow.jobs.plan;
  assert.equal(job.outputs.test_shards, '${{ steps.matrix.outputs.test_shards }}');
  assert.equal(job.outputs.any_plan, '${{ steps.matrix.outputs.any_plan }}');
  const matrix = job.steps.find((step) => step.id === 'matrix');
  assert.equal(matrix.run, 'node scripts/ci-shard.mjs --matrix');
  assert.equal(matrix.env.CI_AFFECTED_BASE, "${{ github.event_name == 'pull_request' && steps.classify.outputs.release_only != 'true' && 'HEAD^1' || '' }}");
  assert.ok(job.steps.slice(0, job.steps.indexOf(matrix)).some((step) => step.run?.startsWith('pnpm install') && step.if.includes("github.event_name == 'pull_request'")));
  assert.deepEqual(testMatrix(shards), ['checks', 'packages', 'source', ...Object.keys(shards).filter((name) => !leanShards.includes(name))], 'the test job runs checks, packages, source and every shard but the lean pool\'s');
  assert.deepEqual(leanTests.strategy.matrix.shard, leanShards, 'test-lean runs the lean pool\'s shards');
  for (const key of ['name', 'runs-on', 'timeout-minutes', 'steps']) assert.deepEqual(leanTests[key], testJob[key], `test-lean's ${key} is the test job's`);
  assert.deepEqual(leanTests.strategy.matrix.node, testJob.strategy.matrix.node, 'on the same Node');
  // The lean job waits for the lean pool's shards and no other's; what verify requires is in ci-changes.test.mjs.
  assert.deepEqual(workflow.jobs.lean.needs, ['test-lean', 'changes']);
  const lean = workflow.jobs.lean.steps.find((step) => /collect\.mjs/.test(step.run ?? '')).run;
  assert.deepEqual([...lean.matchAll(/lean-sweep-([\w-]+)/g)].map((m) => m[1]), leanShards, 'the lean job reads every lean shard\'s captures');
  // A lean shard whose files validate no workflow uploads the hook's marker alone (spec/lean/sweep/capture-register.mjs).
  const upload = testJob.steps.find((step) => step.name === 'Keep the workflows the tests validated, for the lean job').with.path;
  assert.match(upload, /lean-sweep\/\*\.json$/m, 'a lean shard uploads its captures');
  assert.match(upload, /lean-sweep\/reached$/m, 'and the capture hook\'s marker');
  // An any shard installs poppler, Ghostscript and ffmpeg when the plan says a test it runs names one (ci-shard.test.mjs).
  assert.equal(job.outputs.tool_shards, '${{ steps.matrix.outputs.tool_shards }}');
  const tools = testJob.steps.find((step) => /install -y --no-install-recommends poppler-utils ghostscript ffmpeg/.test(step.run ?? ''));
  assert.equal(tools.if, "startsWith(matrix.shard, 'any-') && contains(fromJSON(needs.plan.outputs.tool_shards), matrix.shard)");
  assert.ok(Object.values(shards).some((s) => s.pool === 'any' && s.suites.some((x) => x.name === '@parcha/agentrun-serve')), 'serve is in the any pool');
});

test("on a pull request this repository's any pool runs the tests its changes reach, and lean every test; the merge queue every test", () => {
  const { config } = readConfig(root);
  assert.equal(config.pools.any.affected, true);
  assert.ok(!config.pools.lean.affected, "lean's shards run every test: the lean job's sweep needs a capture from each of its suites");
  const workflow = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const steps = workflow.jobs.test.steps;
  const shard = steps.find((step) => /ci-shard\.mjs/.test(step.run ?? ''));
  assert.equal(shard.env.CI_ANY_PLAN, '${{ needs.plan.outputs.any_plan }}');
  assert.equal(shard.env.CI_AFFECTED_BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}", 'the base is set on a pull request only');
  // The weights are Blacksmith's: a shard on one of GitHub's runners never warns that they are stale.
  assert.equal(shard.env.CI_SHARD_UNTIMED_RUNNER, "${{ runner.environment == 'github-hosted' && '1' || '' }}");
  // HEAD^1 is in the checkout only with a depth of 2 or more (0 is the whole history).
  const depth = steps.find((step) => /^actions\/checkout@/.test(step.uses ?? '')).with['fetch-depth'];
  assert.match(depth, /\(github\.event_name == 'pull_request' && startsWith\(matrix\.shard, 'any-'\)\) \|\| matrix\.shard == 'packages'\) && '2'/, depth);
  // The packages shard's audit blocks only a change to the dependencies against that base; the rest report.
  const mode = steps.find((step) => step.id === 'audit-mode');
  assert.equal(mode.if, "matrix.shard == 'packages'");
  assert.match(mode.run, /mode=report\n\s*if git diff --name-only HEAD\^1 HEAD \| grep -qE '\(\^\|\/\)package\\\.json\$\|\^pnpm-lock\\\.yaml\$\|\^pnpm-workspace\\\.yaml\$'; then mode=block; fi/);
  const verify = steps.find((step) => /^node scripts\/verify-packages\.mjs/.test(step.run ?? ''));
  assert.equal(verify.env.AGENTRUN_AUDIT, '${{ steps.audit-mode.outputs.mode }}');
});

test("the build, the test shards and the required Postgres, console and import-wasm jobs run on Blacksmith in the merge queue and on a pull request from this repository's own branch; a fork's pull request stays on GitHub's runners", () => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const runner = workflow.jobs.build['runs-on'];
  // The expression names the pull request's head repository: a fork's is not this one, so it takes the last arm.
  assert.equal(runner, "${{ (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)) && 'blacksmith-4vcpu-ubuntu-2404' || 'ubuntu-latest' }}");
  // The other five write no expression of their own: each is an alias of the build's `&own-runner` anchor.
  const jobs = parseDocument(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).get('jobs');
  for (const job of ['test', 'test-lean', 'serve-postgres', 'console', 'import-wasm']) {
    assert.ok(isAlias(jobs.getIn([job, 'runs-on'], true)), `${job} runs where the build does`);
    assert.equal(workflow.jobs[job]['runs-on'], runner, `${job} resolves to the build's runner`);
  }
});

const heavy = (file) => file.endsWith('-pg.test.mjs');

test('adding an ordinary file cannot put two heavy Postgres tests on one CI shard', async () => {
  const { shareOf } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const files = ['a-pg.test.mjs', 'b.test.mjs', 'c-pg.test.mjs', 'd-pg.test.mjs'];
  const split = (input) => Array.from({ length: 4 }, (_, i) => shareOf(input, { k: i + 1, n: 4 }));
  const withDummy = split(files.toSpliced(1, 0, 'ab.test.mjs'));
  assert.deepEqual(withDummy, [
    ['a-pg.test.mjs', 'b.test.mjs'], ['c-pg.test.mjs'], ['d-pg.test.mjs'], ['ab.test.mjs'],
  ]);
  for (let at = 0; at <= files.length; at++) {
    const input = files.toSpliced(at, 0, 'dummy.test.mjs');
    const shares = split(input);
    assert.deepEqual(shares.flat().sort(), input.toSorted(), 'every file runs once');
    assert.ok(shares.every((share) => share.filter(heavy).length <= 1), `dummy inserted at ${at}`);
  }
});

test("the Postgres job's files are those that import a store helper, in double or in single quotes", async () => {
  const { pgTestFiles } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const dir = join(scratch, 'pg-files');
  write(join(dir, 'test/double.test.mjs'), 'import { openStore } from "./store-helpers.mjs";\n');
  write(join(dir, 'test/single.test.mjs'), "import { openStore } from './store-helpers.mjs';\n");
  write(join(dir, 'test/other.test.mjs'), "import { other } from './other-helpers.mjs';\n");
  write(join(dir, 'test/store-helpers.mjs'), "export { openStore } from './store-support.mjs';\n");
  assert.deepEqual(pgTestFiles(dir), ['test/double.test.mjs', 'test/single.test.mjs']);
});

test("the Postgres job picks store openers imported inside a test and leaves out a listed raw import", async () => {
  const { pgTestFiles, shareOf } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const dir = join(scratch, 'pg-inner');
  write(join(dir, 'test/inner.test.mjs'), 'test("open", async (t) => { const { storeOn } = await import("./store-helpers.mjs"); await storeOn(t); });');
  write(join(dir, 'test/parallel.test.mjs'), "const [{ stores }] = await Promise.all([import('./runner-support.mjs')]);");
  write(join(dir, 'test/host-scope.test.mjs'), 'const { raw } = await import("./store-target.mjs");');
  const files = pgTestFiles(dir);
  assert.deepEqual(files, ['test/inner.test.mjs', 'test/parallel.test.mjs']);
  assert.deepEqual([1, 2].flatMap((k) => shareOf(files, { k, n: 2 })).sort(), files);
});

test("the Postgres job follows one or more sibling helpers to the store", async () => {
  const { pgTestFiles } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const dir = join(scratch, 'pg-siblings');
  const file = (name, body) => write(join(dir, 'test', name), body);
  file('setup.mjs', 'import { storeOn } from "./store-helpers.mjs"; export const open = (t) => storeOn(t);');
  file('nested.mjs', "export const start = async (t) => (await import('./setup.mjs')).open(t);");
  file('one.test.mjs', 'import { open } from "./setup.mjs"; test("one", (t) => open(t));');
  file('two.test.mjs', 'const { start } = await import("./nested.mjs"); test("two", (t) => start(t));');
  file('plain.mjs', 'import { other } from "./other.mjs"; export const value = () => other;');
  file('other.mjs', 'export { value as other } from "./plain.mjs";');
  file('fixture.mjs', 'import { storeOn } from "./store-helpers.mjs"; export const call = {}; export const open = storeOn;');
  file('known-lines-past-cut.test.mjs', 'import { call } from "./fixture.mjs";');
  file('none.test.mjs', 'import { value } from "./plain.mjs";');
  assert.deepEqual(pgTestFiles(dir), ['test/one.test.mjs', 'test/two.test.mjs']);
});

test("a file the Postgres job leaves out is one of the tests, and a file it runs that opens no store there fails by its name", async () => {
  const { NONE_OPENED } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const tests = join(root, 'packages/serve/test');
  assert.deepEqual([...NONE_OPENED].filter((name) => !existsSync(join(tests, name))), [], 'a name left out is no test file');
  const file = join(scratch, 'opens-none.test.mjs');
  // The database's port is closed: asking for it is what counts here.
  const run = (body, asked) => {
    write(file, `import { askedPgUrl, client, sqliteAdapterTests } from ${JSON.stringify(pathToFileURL(join(tests, 'store-target.mjs')).href)};\n${body}\n`);
    const { AGENTRUN_TEST_PG_OPENS: _, NODE_TEST_CONTEXT: __, ...env } = process.env;
    return spawnSync(process.execPath, [file], { encoding: 'utf8', env: { ...env, AGENTRUN_TEST_PG_URL: 'postgres://127.0.0.1:1/none', ...(asked ? { AGENTRUN_TEST_PG_OPENS: '1' } : {}) } });
  };
  const none = run('void client;', true);
  assert.equal(none.status, 1, none.stderr);
  assert.match(none.stderr, /opens-none\.test\.mjs opened no store on Postgres/);
  for (const [body, asked] of [['await client().catch(() => undefined);', true], ['askedPgUrl();', true], ['sqliteAdapterTests(() => {}, "its queue");', true], ['void client;', false]]) {
    const fine = run(body, asked);
    assert.equal(fine.status, 0, fine.stderr);
  }
});

test("a file the Postgres job leaves out takes nothing from the helpers that opens a store there, at its top or inside a test", async () => {
  const { NONE_OPENED } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const helper = /(?:from |import\()(["'])\.\/(?:store-helpers|store-support|runner-support|store-target)\.mjs\1/;
  /** The openers in the statements that import a helper. */
  const taken = (text) => text.replace(/^\s*(?:\/\/|\/?\*).*$/gm, '').split(/;[ \t]*(?=\n|$)/).filter((one) => helper.test(one))
    .flatMap((one) => one.match(/\b(?:storeOn|stores|scratchConnection|serverStoreOnTarget|freshSchema|askedPgUrl|client)\b/g) ?? []);
  for (const text of [
    'import { quiet, storeOn } from "./store-helpers.mjs";',
    '  const { until, storeOn } = await import("./store-helpers.mjs");',
    '  const [{ storeOn }, { other }] = await Promise.all([import("./store-helpers.mjs"), import("../dist/other.js")]);',
    '  const { store } = await (await import("./store-helpers.mjs")).storeOn(t);',
  ]) assert.deepEqual([...new Set(taken(`const first = 1;\n${text}\nlast();`))], ['storeOn'], text);
  assert.deepEqual(taken('import { runRow, scratchConnection } from "./store-support.mjs";'), ['scratchConnection']);
  const named = [...NONE_OPENED].map((name) => [name, taken(readFileSync(join(root, 'packages/serve/test', name), 'utf8'))]);
  assert.deepEqual(named.filter(([, openers]) => openers.length), [], 'left out, and opens a store on Postgres');
});

test("the Postgres job's shares hold every test file that opens the store once, none empty, and ci.yml runs each of them", async () => {
  const { parseShard, pgTestFiles, shareOf } = await import('../packages/serve/scripts/test-pg-files.mjs');
  assert.deepEqual(shareOf(['a', 'b', 'c', 'd', 'e'], { k: 2, n: 3 }), ['b', 'e'], 'every third file from the second');
  assert.deepEqual(parseShard('--shard=2/4'), { k: 2, n: 4 });
  for (const text of ['--shard=0/4', '--shard=5/4', '--shard=2', '--shard=a/b', '--shard', '--shard=1/4x']) assert.throws(() => parseShard(text), /is not --shard=<k>\/<n>/, text);
  const files = pgTestFiles(join(root, 'packages/serve'));
  for (const n of [1, 7, PG_SHARDS]) {
    const shares = Array.from({ length: n }, (_, index) => shareOf(files, { k: index + 1, n }));
    assert.deepEqual(shares.flat().sort(), [...files].sort(), `${n} shares hold every file once`);
  }
  const job = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).jobs['serve-postgres'];
  assert.equal(job.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.pg_shards) }}', 'the plan job names the shares');
  const named = pgShares(), n = named.length;
  assert.deepEqual(named, Array.from({ length: n }, (_, index) => `${index + 1}/${n}`), 'without a pick, the shares 1 to n of every file');
  const listed = named.map((share) => parseShard(`--shard=${share}`).k);
  const suite = job.steps.find((step) => (step.run ?? '').endsWith(' pnpm --filter ./packages/serve run test:pg --shard=${{ matrix.shard }}'));
  assert.ok(suite, "the suite's step runs the matrix's share");
  assert.equal(suite.env.AGENTRUN_TEST_PG_FILES, '${{ needs.plan.outputs.pg_files }}', 'of the files the plan picked');
  const kept = job.steps.find((step) => (step.uses ?? '').startsWith('actions/upload-artifact@'));
  assert.equal(kept?.with.path, suite.env.AGENTRUN_TEST_RESULTS, 'the results the suite writes are the ones kept');
  assert.equal(kept.if, 'always()', 'of a failed share too');
  assert.equal(suite.env?.NODE_COMPILE_CACHE, "${{ github.event_name == 'pull_request' && format('{0}/pg-compile-cache', runner.temp) || '' }}",
    'only pull requests reuse compiled modules, in the temporary directory of each shard');
  assert.equal(job.env?.NODE_COMPILE_CACHE, undefined, 'setup does not populate the test cache');
  assert.equal(job.name, 'serve store on Postgres (${{ matrix.shard }})');
  const shares = listed.map((k) => shareOf(files, { k, n }));
  const split = shares.map((share, i) =>
    `Shard ${i + 1} (${share.length} files) — ${share.filter(heavy).join(', ') || 'none'}`).join('\n');
  assert.deepEqual(shares.flat().sort(), files, `Each Postgres file must run once\n${split}`);
  const count = files.filter(heavy).length;
  assert.ok(count <= n, `${count} heavy Postgres tests exceed the ${n} CI shards\n${split}`);
  assert.ok(shares.every((share) => share.filter(heavy).length <= 1), `Heavy Postgres tests share a shard\n${split}`);
  assert.ok(shares.every((share) => share.length), `Empty Postgres share\n${split}`);
});

test("the Postgres job's shares hold every file once and take about the same expected time, however many shares", async () => {
  const { expectedSeconds, pgTestFiles, shareOf, TIMED } = await import('../packages/serve/scripts/test-pg-files.mjs');
  const files = pgTestFiles(join(root, 'packages/serve'));
  assert.deepEqual(Object.keys(TIMED).filter((file) => !files.includes(file)), [], 'a listed time names no test file that opens the store');
  const sum = (share) => share.reduce((total, file) => total + expectedSeconds(file), 0);
  for (let n = 1; n <= PG_SHARDS; n++) {
    const shares = Array.from({ length: n }, (_, index) => shareOf(files, { k: index + 1, n }));
    assert.deepEqual(shares.flat().sort(), [...files].sort(), `${n} shares hold every file once`);
    const times = shares.map(sum);
    const most = Math.max(1.1 * sum(files) / n, ...files.map(expectedSeconds));
    assert.ok(Math.max(...times) <= most, `of ${n} shares one is expected to take over ${Math.round(most)} s: ${times.map(Math.round).join(', ')}`);
  }
});

test('every step of the runas job runs in one named half or in both, and the two halves run every suite the job names', () => {
  const { runas } = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).jobs;
  const parts = runas.strategy.matrix.part;
  assert.deepEqual(parts, ['scripts', 'logins']);
  assert.deepEqual([runas.strategy.matrix.include, runas.strategy.matrix.exclude], [undefined, undefined], 'every half on every runner');
  const halves = Object.fromEntries(parts.map((part) => [part, []]));
  for (const step of runas.steps) {
    const what = step.name ?? step.uses ?? step.run;
    if (step.if === undefined || step.if === 'always()') {
      assert.doesNotMatch(step.run ?? '', /test-run\.mjs|go test/, `${what}: a suite runs in one half`);
      continue;
    }
    const part = /^matrix\.part == '(\w+)'$/.exec(step.if)?.[1];
    assert.ok(parts.includes(part), `${what} runs in no half: if: ${step.if}`);
    if (/test-run\.mjs|go test/.test(step.run ?? '')) halves[part].push(what);
  }
  assert.deepEqual(parts.map((part) => halves[part].length), [3, 6], JSON.stringify(halves));
});

test("a pull request's Postgres shares grow with its picks, about a minute of tests each; no pick, no job", () => {
  const files = Array.from({ length: 200 }, (_, i) => `packages/serve/test/${i}.test.mjs`);
  const timings = { files: Object.fromEntries(files.map((file) => [file, 16.2])) };
  const shares = (count) => pgShares({ picked: files.slice(0, count), timings });
  assert.deepEqual(shares(0), []);
  assert.deepEqual(shares(1), ['1/1']);
  assert.deepEqual(shares(10), ['1/1'], 'ten files of 16.2 s at 2.7 at once: a minute');
  assert.deepEqual(shares(20), ['1/2', '2/2']);
  assert.equal(shares(200).length, pgShares().length, 'never more than the full suite takes');
});

test('a pool\'s "affected" is true or false', () => {
  const root = repo('affected-flag', { workspaces: { a: ['@x/a', "node --test 'test/*.test.mjs'", ['test/a.test.mjs']] }, config: { pools: { any: { shards: 1, affected: 'yes' } } } });
  assert.throws(() => testShards(root), /the pool any's "affected" is true or false, not "yes"/);
});

test('a file a named pool lists runs once: the rest pool drops it from its own suite', () => {
  const { config } = readConfig(root);
  const shards = Object.values(testShards(root));
  const seen = new Map();
  for (const shard of shards) for (const unit of shard.units) if (unit.kind === 'file') seen.set(unit.path, (seen.get(unit.path) ?? 0) + 1);
  assert.deepEqual([...seen].filter(([, n]) => n > 1), []);
  assert.ok(config.rootSuites.includes('test:workflows') && seen.has('packages/serve/test/durable-crash-sweep.test.mjs'));
});

test('the affected matrix covers the selected files and whole suites once, a file the lean pool pins among them', () => {
  const files = Array.from({ length: 50 }, (_, i) => `test/${i}.test.mjs`);
  const pinned = 'packages/a/test/0.test.mjs';
  const root = repo('sizing', {
    workspaces: { a: ['a', "node --test --test-concurrency=1 'test/*.test.mjs'", files], b: ['b', 'node run.mjs', []] },
    scripts: { pinned: `node --test ${pinned}` },
    config: { rootSuites: ['pinned'], whole: { b: 'node run.mjs' }, pools: { lean: { shards: 1, suites: ['pinned'] }, any: { shards: 20, affected: true } } },
  });
  const paths = files.map((file) => `packages/a/${file}`);
  const timings = { files: Object.fromEntries(paths.map((path) => [path, 30])), parallelism: {}, walls: { b: 10 } };
  const matrix = (count, whole = false) => {
    const picked = paths.slice(0, count);
    const affected = { files: new Set(picked), suites: new Set(whole ? ['a', 'b'] : ['a']) };
    const shards = testShards(root, { timings, affected });
    assert.deepEqual(testMatrix(shards, []).slice(0, 2), ['checks', 'any-1'], 'no package consumer unless it is asked for');
    const names = testMatrix(shards).slice(3);
    assert.deepEqual(names.flatMap((name) => ids(shards[name])).sort(), [...picked.map((path) => `file:${path}`), ...(whole ? ['suite:b'] : [])].sort());
    assert.deepEqual(ids(shards['lean-1']), [`file:${pinned}`]);
    return names.length;
  };
  assert.equal(matrix(0), 1, 'one no-op shard when nothing is picked');
  assert.equal(matrix(1), 1, 'the pinned file runs here too: a pull request may leave the lean pool out');
  assert.equal(matrix(2), 1, 'a few seconds over a minute still round to one worker');
  assert.equal(matrix(3), 2);
  assert.equal(matrix(5), 3);
  assert.equal(matrix(7), 4);
  assert.equal(matrix(15), 8, 'more work in the same package can use more workers');
  assert.equal(matrix(49), 20, 'one package can fill the pool');
  assert.equal(matrix(49, true), 20, 'the configured maximum for a broad selection');
  timings.files[paths[0]] = 200;
  assert.equal(matrix(1), 1, 'one slow file still needs only one worker');
});

test("each test job in ci.yml, and each copy and try of one, keeps its results under a name of its own", () => {
  const { jobs } = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const kept = Object.entries(jobs).flatMap(([id, { strategy, steps }]) => steps.filter((step) => /^(test|pg)-results/.test(step.with?.name))
    .map((step) => ({ id, copies: strategy?.matrix !== undefined, with: step.with })));
  assert.ok(kept.length >= 9, `${kept.length}`);
  // The lean shards run the test job's own steps; no shard is in both (above).
  const names = kept.filter(({ id }) => id !== 'test-lean').map((step) => step.with.name);
  assert.equal(new Set(names).size, names.length, names.join('\n'));
  for (const { id, copies, with: { name, overwrite } } of kept) {
    assert.equal(overwrite, undefined, `${id}: a taken name fails the upload`);
    // A second try keeps its own beside the first's, whose red rows are the ones to read.
    assert.ok(name.endsWith("${{ github.run_attempt != '1' && format('-try-{0}', github.run_attempt) || '' }}"), name);
    if (copies) assert.match(name, /\$\{\{ (matrix|strategy)\./, id);
  }
});
