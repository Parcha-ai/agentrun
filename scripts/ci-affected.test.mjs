// What a pull request's CI runs, on a made-up repository: the tests nearest its changes and nothing wider, every test only when
// git cannot give the diff, a whole suite only for a pick of its own, and on Postgres the picked files that open the store.
// Then the plan: the pool keeps only those units, shared by time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { PG_ALL, affectedPg, affectedSince, affectedTests } from './ci-affected.mjs';
import { plan, readConfig, testShards } from './ci-plan.mjs';
import * as testAffected from './test-affected.mjs';

// Two split suites (@fx/a, @fx/b), a whole one (@fx/w, its runner listing its files with --list), the root's test:release
// over scripts/*.test.mjs, an `any` pool of two shards that runs the affected tests and a `fixed` pool that runs @fx/b whole.
const FILES = {
  'package.json': JSON.stringify({ name: 'fx', private: true, workspaces: ['packages/*'], scripts: { 'test:release': "node --test 'scripts/*.test.mjs'" } }),
  'scripts/ci-shards.json': JSON.stringify({
    rootSuites: ['test:release'], whole: { '@fx/w': 'node run.mjs' },
    pools: { fixed: { shards: 1, suites: ['@fx/b'] }, any: { shards: 2, affected: true } },
  }),
  'scripts/tool.mjs': 'export const tool = 1;\n',
  'scripts/tool.test.mjs': "import { tool } from './tool.mjs';\n",
  '.github/workflows/ci.yml': 'on: push\n',
  'docs/guide.md': '# Guide\n',
  'packages/a/package.json': JSON.stringify({ name: '@fx/a', version: '1.0.0', type: 'module', exports: { '.': './dist/index.js' }, scripts: { build: 'tsc -p tsconfig.json', test: "node --test 'test/*.test.mjs'" } }),
  'packages/a/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
  'packages/a/README.md': '# a\n',
  'packages/a/src/index.ts': "export { one } from './one.js';\n",
  'packages/a/src/one.ts': 'export const one = 1;\n',
  // Read by listing its folder: no import or name reaches it.
  'packages/a/migrations/0001_init.sql': 'create table t (id int);\n',
  'packages/a/test/one.test.mjs': "import { one } from '../dist/index.js';\n",
  'packages/a/test/plain.test.mjs': "import test from 'node:test';\n",
  'packages/b/package.json': JSON.stringify({ name: '@fx/b', version: '1.0.0', type: 'module', scripts: { test: "node --test 'test/*.test.mjs'" } }),
  'packages/b/test/b.test.mjs': "import { one } from '@fx/a';\n",
  'packages/w/package.json': JSON.stringify({ name: '@fx/w', version: '1.0.0', type: 'module', scripts: { test: 'node run.mjs' } }),
  'packages/w/run.mjs': "if (process.argv.includes('--list')) console.log('test/w.test.mjs\\ntest/smoke.test.mjs');\n",
  'packages/w/src/w.mjs': 'export const w = 1;\n',
  'packages/w/test/w.test.mjs': "import { w } from '../src/w.mjs';\n",
  'packages/w/test/smoke.test.mjs': "import test from 'node:test';\n",
};
const SMOKE = { '@fx/a': 'test/plain.test.mjs', '@fx/w': 'test/smoke.test.mjs' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ci-affected-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const run = (root, changed, smoke = {}) => affectedTests(root, changed, { smoke, guards: {}, treeWide: {} });
const picked = (result) => [...result.files].sort();

test('a source change runs the tests that import that file, in every package, and the smoke set; one that reaches it through another file waits for the queue', (t) => {
  const root = fixture(t);
  const direct = run(root, ['packages/a/src/index.ts'], SMOKE);
  assert.equal(direct.full, undefined);
  assert.deepEqual(picked(direct), ['packages/a/test/one.test.mjs', 'packages/a/test/plain.test.mjs', 'packages/b/test/b.test.mjs']);
  assert.deepEqual([...direct.suites].sort(), ['@fx/a', '@fx/b']);
  assert.deepEqual(picked(run(root, ['packages/a/src/one.ts'], SMOKE)), ['packages/a/test/plain.test.mjs'], 'only index.ts imports one.ts');
});

test('a whole suite runs for a pick of its own, never for its smoke file alone', (t) => {
  const root = fixture(t);
  assert.ok(!run(root, ['docs/guide.md'], SMOKE).suites.has('@fx/w'), 'its smoke file alone does not run a whole suite');
  const own = run(root, ['packages/w/src/w.mjs'], SMOKE);
  assert.ok(own.suites.has('@fx/w'));
  assert.ok(own.files.has('packages/w/test/w.test.mjs'));
});

test('a script, a workflow or a root manifest runs the tests that import or name it, never every test', (t) => {
  const root = fixture(t);
  assert.deepEqual(picked(run(root, ['scripts/tool.mjs'])), ['scripts/tool.test.mjs']);
  assert.deepEqual(picked(run(root, ['scripts/tool.test.mjs'])), ['scripts/tool.test.mjs']);
  for (const path of ['.github/workflows/ci.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/ci-shards.json', 'packages/a/package.json', 'packages/a/migrations/0001_init.sql']) {
    const result = run(root, [path], SMOKE);
    assert.equal(result.full, undefined, path);
    assert.deepEqual(picked(result), ['packages/a/test/plain.test.mjs'], path);
    assert.deepEqual(result.paths, [{ path, kinds: {}, note: existsSync(join(root, path)) ? 'no test imports or names it' : 'deleted; no test names it' }]);
  }
});

test('a change to a file that prices, starts, books or caps a call runs the tests REACHES names for it, however long they take', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const sets = testAffected.readTestSets(root), packages = testAffected.readPackages(root);
  const source = execFileSync('git', ['ls-files', 'packages/serve/src'], { cwd: root, encoding: 'utf8' }).split('\n').filter((path) => path.endsWith('.ts'));
  for (const { paths, files } of testAffected.REACHES) {
    // Each name the pattern spells out is a file here.
    for (const name of paths.source.matchAll(/(?<=[(|:])[a-z][a-z-]*(?=[|)])/g)) assert.ok(source.some((path) => paths.test(path) && path.endsWith(`/${name[0]}.ts`)), `${name[0]} is no file of serve's source`);
    const result = affectedTests(root, source.filter((path) => paths.test(path)), { sets, packages });
    assert.deepEqual(result.warnings, []);
    for (const file of files) assert.ok(result.near.has(`packages/serve/${file}`) && !result.slow.includes(`packages/serve/${file}`), file);
  }
});

test('a source file of serve named for a price, a rate, a cost, a cap, a charge or a booking is in REACHES', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const source = execFileSync('git', ['ls-files', 'packages/serve/src'], { cwd: root, encoding: 'utf8' }).split('\n').filter((path) => path.endsWith('.ts'));
  // Words that only hold one of those.
  const money = (path) => /price|rate|cost|cap|charge|book/.test(path.split('/').at(-1).replace(/capture|capacity|capability|migrate/g, ''));
  assert.ok(source.filter(money).length > 10);
  assert.deepEqual(source.filter((path) => money(path) && !testAffected.REACHES.some(({ paths }) => paths.test(path))), [], 'add it to REACHES in scripts/test-affected.mjs');
});

test('a test file over the limit is left to the queue and named, unless the pull request changes it', (t) => {
  const root = fixture(t);
  const slow = 'packages/a/test/one.test.mjs';
  const with41 = (changed) => affectedTests(root, changed, { smoke: {}, guards: {}, treeWide: {}, seconds: { [slow]: testAffected.NEAR_SECONDS + 1 } });
  const left = with41(['packages/a/src/index.ts']);
  assert.deepEqual([picked(left), left.slow], [['packages/b/test/b.test.mjs'], [slow]]);
  const changed = with41([slow]);
  assert.deepEqual([picked(changed), changed.slow], [[slow], []]);
});

test('on Postgres a pull request runs the picked files that open the store, and every one for a change to the Postgres store', () => {
  const every = ['packages/serve/test/a.test.mjs', 'packages/serve/test/b.test.mjs'];
  const of = (changed, files) => affectedPg({ changed, files: new Set(files) }, every);
  assert.deepEqual(of(['packages/serve/src/server.ts'], [every[1], 'packages/serve/test/other.test.mjs']), [every[1]]);
  assert.deepEqual(of(['docs/guide.md'], []), []);
  for (const path of ['packages/serve/src/store/postgres/migrations/0001.sql', 'packages/serve/src/store/postgres/store.ts', 'packages/serve/test/pg/compose.yaml', 'packages/serve/scripts/test-pg-files.mjs', 'packages/serve/scripts/test-run.mjs', 'packages/serve/test/store-target.mjs']) {
    assert.deepEqual(of([path], []), every, path);
  }
  assert.deepEqual(affectedPg({ full: 'the diff cannot be read' }, every), every);
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const tracked = execFileSync('git', ['-C', repo, 'ls-files', 'packages/serve'], { encoding: 'utf8' }).split('\n');
  for (const pattern of PG_ALL) assert.ok(tracked.some((path) => pattern.test(path)), `${pattern} matches a file here`);
});

test('Markdown, a file outside the packages that no test reaches and a deleted file run nothing beyond the smoke set', (t) => {
  const root = fixture(t);
  for (const path of ['packages/a/README.md', 'docs/guide.md', 'deploy/compose.yaml', 'packages/a/src/gone.ts', 'packages/a/test/gone.test.mjs']) {
    if (path === 'deploy/compose.yaml') { mkdirSync(join(root, 'deploy'), { recursive: true }); writeFileSync(join(root, path), 'services: {}\n'); }
    const result = run(root, [path], SMOKE);
    assert.equal(result.full, undefined, path);
    assert.deepEqual(picked(result), ['packages/a/test/plain.test.mjs'], path);
  }
});

// #3689 added packages/import/test/pool-oom.test.mjs with an unreviewed entry check. Its pull request's CI picked that
// file, its package's smoke file and the other smoke files, never scripts/entry-points.test.mjs, which reads every
// tracked script: the policy broke in the merge queue, and every group stacked behind it failed with it.
test('a test that reads the whole tree runs for any change: a new test file in a package picks it; no change picks nothing', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'scripts/tree.test.mjs'), '// Reads every tracked script (git ls-files), as entry-points.test.mjs does: no import or name says which.\n');
  const added = 'packages/b/test/new.test.mjs';
  writeFileSync(join(root, added), "import test from 'node:test';\n");
  const treeWide = { 'test:release': ['scripts/tree.test.mjs'] };
  const result = affectedTests(root, [added], { smoke: {}, guards: {}, treeWide });
  assert.equal(result.full, undefined);
  assert.deepEqual(picked(result), [added, 'scripts/tree.test.mjs'], 'the policy test runs on the pull request, not first in the queue');
  assert.deepEqual([...result.suites].sort(), ['@fx/b', 'test:release']);
  assert.deepEqual(picked(affectedTests(root, ['docs/guide.md'], { smoke: {}, guards: {}, treeWide })), ['scripts/tree.test.mjs'], 'Markdown is part of the tree too');
  assert.deepEqual(picked(affectedTests(root, [], { smoke: {}, guards: {}, treeWide })), [], 'no change, nothing');
  const stale = affectedTests(root, [added], { smoke: {}, guards: {}, treeWide: { 'test:release': ['scripts/gone.test.mjs'] } });
  assert.deepEqual(stale.warnings, ['TREE_WIDE names test:release scripts/gone.test.mjs, which is not one of its test files here; update TREE_WIDE in scripts/test-affected.mjs']);
});

test("this tree's whole-tree tests are listed, and each is a file here", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const listed = testAffected.TREE_WIDE?.['test:release'] ?? [];
  for (const file of ['scripts/entry-points.test.mjs', 'scripts/typebox-out.test.mjs', 'scripts/doc-checkpoint.test.mjs', 'scripts/check-doc-anchors.test.mjs', 'scripts/published-text.test.mjs',
    'scripts/store-sql-guard.test.mjs', 'scripts/store-stray-files.test.mjs', 'scripts/commit-observers.test.mjs', 'scripts/watch-events-p5.test.mjs', 'scripts/build-workspaces.test.mjs', 'scripts/pi-ranges.test.mjs',
    'scripts/package-allowlist.test.mjs']) {
    assert.ok(listed.includes(file), `${file} reads every tracked file of its kind: TREE_WIDE in scripts/test-affected.mjs runs it for any change`);
  }
  assert.ok((testAffected.TREE_WIDE?.['@parcha/agentrun-serve'] ?? []).includes('test/docker-context.test.mjs'), "docker-context.test.mjs reads what the console imports and other packages' build scripts: TREE_WIDE runs it for any change");
  // Each file is relative to its suite's directory, and one of that suite's test files.
  const sets = testAffected.readTestSets(repo);
  for (const [name, files] of [...Object.entries(testAffected.TREE_WIDE), ...Object.entries(testAffected.GUARDS)]) {
    const set = sets.find((one) => one.name === name);
    assert.ok(set, `${name} is not a suite here`);
    for (const file of files) assert.ok(set.files.includes(file) && existsSync(join(repo, set.dir, file)), `${name} ${file} is not a test file here`);
  }
});

test("the changes are the diff from a merge commit's first parent; only a base that names no commit runs every test", (t) => {
  const root = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('switch', '-q', '-c', 'topic');
  writeFileSync(join(root, 'packages/a/src/index.ts'), "export { one } from './one.js';\nexport const two = 2;\n");
  git('commit', '-q', '-am', 'topic');
  git('switch', '-q', 'main');
  // main moves on after the branch point: its change is the base's, not the pull request's.
  writeFileSync(join(root, 'docs/guide.md'), '# Guide, again\n');
  git('commit', '-q', '-am', 'main moves');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'topic');
  const result = affectedSince(root, 'HEAD^1', { smoke: {}, guards: {}, treeWide: {} });
  assert.deepEqual(result.changed, ['packages/a/src/index.ts']);
  assert.deepEqual(picked(result), ['packages/a/test/one.test.mjs', 'packages/b/test/b.test.mjs']);
  const missing = affectedSince(root, 'no-such-ref', { smoke: {} });
  assert.equal(missing.full, 'the paths changed since no-such-ref cannot be read: no-such-ref names no commit in this checkout');
});

test('the affected pool keeps only the picked units, shared out by time; another pool keeps every unit of its own', (t) => {
  const root = fixture(t);
  const ids = (shards, pool) => Object.values(shards).filter((shard) => shard.pool === pool).flatMap((shard) => shard.units.map((unit) => unit.id)).sort();
  const every = testShards(root);
  assert.deepEqual(ids(every, 'any'), ['file:packages/a/test/one.test.mjs', 'file:packages/a/test/plain.test.mjs', 'file:scripts/tool.test.mjs', 'suite:@fx/w']);
  assert.ok(Object.values(every).every((shard) => shard.affected === false));
  const affected = run(root, ['packages/a/src/index.ts']);
  const shards = testShards(root, { affected });
  assert.deepEqual(ids(shards, 'any'), ['file:packages/a/test/one.test.mjs']);
  assert.deepEqual(ids(shards, 'fixed'), ['file:packages/b/test/b.test.mjs'], 'a pool not marked affected runs every test of its own');
  assert.deepEqual(Object.fromEntries(Object.entries(shards).map(([name, shard]) => [name, [shard.affected, shard.units.length]])), { 'fixed-1': [false, 1], 'any-1': [true, 1] });
});

test('a source file many tests import takes as many shards as its tests need, up to the full pool', (t) => {
  const root = fixture(t);
  const { config, timings } = readConfig(root);
  config.pools.any.shards = 20;
  for (let i = 0; i < 60; i++) {
    const path = `packages/a/test/importer-${i}.test.mjs`;
    writeFileSync(join(root, path), "import { one } from '../dist/index.js';\n");
    timings.files[path] = 35;
  }
  const any = (shards) => Object.values(shards).filter((shard) => shard.pool === 'any');
  const all = any(testShards(root, { config, timings })).flatMap((shard) => shard.units);
  const assignments = (shards) => shards.map(({ units, seconds }) => [seconds, units.map((unit) => unit.id)]);
  const affected = run(root, ['packages/a/src/index.ts']);
  const chosen = all.filter((unit) => affected.files.has(unit.path));
  assert.equal(chosen.length, 61);
  const actual = any(testShards(root, { config, timings, affected }));
  assert.equal(actual.length, 18);
  assert.deepEqual(assignments(actual), assignments(plan(chosen, 18)));
});
