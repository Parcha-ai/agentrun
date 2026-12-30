// The timings refresh on made-up logs: node --test's TAP and vitest's lines read per suite, a test credited to the one
// file that declares its name (a template name too, never an ambiguous one), and each suite's parallelism and wall.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { carriedOver, fileOf, keptTimes, literals, readLog, timingsOf } from './ci-timings.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'ci-timings-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); };
const at = (second, line) => `2026-01-01T00:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}.0000000Z ${line}`;

test('a test is credited to the one file declaring its name, a template name by its pattern; an ambiguous or unknown name to none', () => {
  const declared = [
    { file: 'a.test.mjs', names: [{ exact: 'opens a run' }, { pattern: /^a box of [^]* starts$/ }] },
    { file: 'b.test.mjs', names: [{ exact: 'twice' }, { exact: 'a # in a name' }] },
    { file: 'c.test.mjs', names: [{ exact: 'twice' }] },
  ];
  assert.equal(fileOf(declared, 'opens a run'), 'a.test.mjs');
  assert.equal(fileOf(declared, 'a box of docker starts'), 'a.test.mjs');
  assert.equal(fileOf(declared, 'a \\# in a name'), 'b.test.mjs', "TAP's escaped #");
  assert.equal(fileOf(declared, 'twice'), undefined);
  assert.equal(fileOf(declared, 'nobody declares this'), undefined);
  // A name declared exactly is its file's, though a template elsewhere would match it; a template's own names stay its.
  const broad = [...declared, { file: 'd.test.mjs', names: [{ pattern: /^[^]*: [^]*$/ }] }, { file: 'e.test.mjs', names: [{ exact: 'run: opens' }] }];
  assert.equal(fileOf(broad, 'run: opens'), 'e.test.mjs');
  assert.equal(fileOf(broad, 'box: starts'), 'd.test.mjs');
});

test("a template's pattern is its literal text, a substitution's own braces counted", () => {
  assert.deepEqual(literals("a run SIGKILLed ${{ request: 'mid-request', idle: 'idle' }[mode]} leaves ${n} alive"), ['a run SIGKILLed ', ' leaves ', ' alive']);
  assert.deepEqual(literals('no substitution, an escaped \\${x}'), ['no substitution, an escaped \\${x}']);
});

test('a log gives each suite its top-level tests, vitest files and wall, and each pi type-check its time', () => {
  const log = [
    at(0, '##[group]npm exec -w @x/a -c "node --test --test-timeout=600000 test/one.test.mjs"'),
    at(1, 'TAP version 13'), at(1, '# Subtest: opens a run'), at(2, 'ok 1 - opens a run'), at(2, '  ---'), at(2, '  duration_ms: 1500.5'),
    at(2, '    # Subtest: a nested test is not top-level'), at(2, '    ok 1 - a nested test is not top-level'), at(2, '      duration_ms: 99999'),
    at(3, 'not ok 2 - fails # SKIP'), at(3, '  duration_ms: 250'), at(4, '# duration_ms 4000'), at(4, '##[endgroup]'),
    at(5, '##[group]npm run test -w @x/v'), at(6, ' ✓ test/v.test.ts (3 tests) 2500ms'), at(9, '   Duration  3.20s (transform 1ms)'), at(9, '##[endgroup]'),
    at(10, '$ npm run typecheck -w @x/a'), at(17, '$ npm run test -w @x/a'),
  ].join('\n');
  const { suites, typechecks } = readLog(log, []);
  assert.deepEqual(suites, [
    { suite: '@x/a', tests: [['opens a run', 1.5005], ['fails', 0.25]], files: [], wall: 4 },
    { suite: '@x/v', tests: [], files: [['test/v.test.ts', 2.5]], wall: 3.2 },
    { suite: '@x/a', tests: [], files: [], wall: undefined },
  ]);
  assert.deepEqual(typechecks, [['@x/a', 7]]);
});

test("a log in node --test's spec reporter gives each suite its top-level tests and wall; a nested test, a warning and the failures' recap are not counted", () => {
  const log = [
    at(0, '##[group]npm exec -w @x/a -c "node --test --test-timeout=600000 test/one.test.mjs"'),
    at(1, '(node:12513) ExperimentalWarning: SQLite is an experimental feature and might change at any time'),
    at(1, '✔ opens a run (1500.5ms)'),
    at(2, '▶ a parent'), at(2, '  ✔ a nested test is not top-level (99999ms)'), at(2, '✔ a parent (300ms)'),
    at(3, '✖ fails (250ms)'), at(3, '﹣ skipped (0.5ms) # SKIP no key here'), at(3, '✔ a name (with parentheses) (2000ms)'),
    at(4, '✖ failing tests:'), at(4, '✖ fails (250ms)'),
    at(4, 'ℹ tests 5'), at(4, 'ℹ duration_ms 4000.25'), at(4, '##[endgroup]'),
  ].join('\n');
  assert.deepEqual(readLog(log, []).suites, [
    { suite: '@x/a', tests: [['opens a run', 1.5005], ['a parent', 0.3], ['fails', 0.25], ['skipped', 0.0005], ['a name (with parentheses)', 2]], files: [], wall: 4.00025 },
  ]);
});

test("the timings are each file's median over the logs, each suite's file total over its wall, and a whole suite's wall", () => {
  const root = join(scratch, 'repo');
  write(join(root, 'package.json'), { name: 'repo', private: true, workspaces: ['packages/*'], scripts: { 'test:viewer': 'node scripts/view.mjs' } });
  write(join(root, 'packages/a/package.json'), { name: '@x/a', scripts: { test: "node --test 'test/*.test.mjs'" } });
  write(join(root, 'packages/a/test/one.test.mjs'), "test('opens a run', () => {}); test(`a box of ${kind} starts`, () => {});");
  // A RegExp's .test(`${a} ${b}`) is no test declared: read as one, its pattern would match every name, so none is credited.
  write(join(root, 'packages/a/test/two.test.mjs'), "test(\"closes it\", () => { /x/.test(`${a} ${b}`); });");
  write(join(root, 'scripts/ci-shards.json'), { rootSuites: ['test:viewer'], whole: { 'test:viewer': 'node scripts/view.mjs' }, pools: { any: { shards: 1 } } });
  const run = (one, two, wall) => [
    at(0, '##[group]npm exec -w @x/a -c "node --test test/one.test.mjs test/two.test.mjs"'),
    at(1, 'ok 1 - opens a run'), at(1, `  duration_ms: ${one * 1000}`), at(1, 'ok 2 - a box of local starts'), at(1, '  duration_ms: 1000'),
    at(2, 'ok 3 - closes it'), at(2, `  duration_ms: ${two * 1000}`), at(3, `# duration_ms ${wall * 1000}`), at(3, '##[endgroup]'),
    at(4, '##[group]npm run test:viewer'), at(5, `# duration_ms ${wall * 2000}`), at(6, '##[endgroup]'),
  ].join('\n');
  const timings = timingsOf(root, [run(3, 2, 2), run(5, 4, 4), run(9, 6, 3)]);
  assert.deepEqual(timings.files, { 'packages/a/test/one.test.mjs': 6, 'packages/a/test/two.test.mjs': 4 });
  // Totals 6/2, 10/4 and 16/3: the 90th percentile of 3, 2.5 and 5.33, what the suite keeps up with its slots full.
  assert.deepEqual(timings.parallelism['@x/a'], 5.3);
  assert.deepEqual(timings.walls, { 'test:viewer': 6 });
});

test('kept results weigh each file by what no other test holds, whatever the names: a suite by its own time, a test with its subtests, the median over the runs', () => {
  const root = join(scratch, 'kept');
  for (const file of ['one', 'two']) write(join(root, `packages/a/test/${file}.test.mjs`), '');
  const line = (file, ms, more = {}) => JSON.stringify({ type: 'pass', name: 'the same name', of: `/work/repo/repo/packages/a/test/${file}.test.mjs`, nesting: 0, ms, ...more });
  // One: a suite of two side by side, then a test. Two: a test that holds one.
  const run = (one, two) => [line('one', one, { nesting: 1 }), line('one', one, { nesting: 1, type: 'fail' }), line('one', one, { suite: true }), line('one', 1_000),
    line('two', two, { nesting: 1 }), line('two', two), line('gone', 9_000), JSON.stringify({ type: 'end', counts: {} })].join('\n') + '\n';
  assert.deepEqual(keptTimes(root, [run(20_000, 1_000), run(40_000, 3_000), run(60_000, 2_000)]), { 'packages/a/test/one.test.mjs': 41, 'packages/a/test/two.test.mjs': 2 });
  assert.deepEqual(keptTimes(root, []), {});
  assert.throws(() => keptTimes(root, [line('one', 1, { nesting: undefined })]), /do not say which test holds which/);
});

test('a refresh keeps the weight of a file the logs did not measure while the file exists, and drops a file that is gone', () => {
  const previous = { 'a/sweep.test.mjs': 52, 'a/fast.test.mjs': 1, 'a/gone.test.mjs': 30 };
  const measured = { 'a/fast.test.mjs': 2, 'a/new.test.mjs': 5 };
  const exists = (path) => path !== 'a/gone.test.mjs';
  assert.deepEqual(carriedOver(previous, measured, exists), { 'a/fast.test.mjs': 2, 'a/new.test.mjs': 5, 'a/sweep.test.mjs': 52 });
  assert.deepEqual(carriedOver(undefined, measured, exists), measured);
});
